"""Stocktake maker and checker policy with isolated, synthetic organizations."""

import pytest

from app.core.tenancy import set_tenant
from app.models import AuditLog, DomainEvent, Inventory, RoleEnum, StockDocument, Stocktake, StocktakeLine, User
from app.models_notification import Notification
from app.services import stock_ledger
from app.services.exceptions import ConflictError
from tests.api.test_stocktakes import _auth, _count, env  # noqa: F401


def _threshold(client, org, value):
    response = client.put("/valuation/settings", headers=_auth(org["admin"]), json={"count_approval_value": value})
    assert response.status_code == 200


def _grant(client, org, permission):
    response = client.put(f"/permissions/warehouse_manager/{permission}", headers=_auth(org["admin"]),
                          json={"allowed": True, "reason": "Fixture approval permission"})
    assert response.status_code == 200


def _checker(db, org):
    set_tenant(db, org["org"].id)
    checker = User(username="scope-checker", email="scope-checker@example.com", role=RoleEnum.ORG_ADMIN, hashed_password="fixture")
    db.add(checker)
    db.commit()
    return checker


def _counting(client, org, creator, *product_names):
    response = client.post("/stocktakes/", headers=_auth(creator), json={
        "warehouse_id": org["tehran"].id, "scope": "partial", "product_ids": [org["products"][n].id for n in product_names],
    })
    assert response.status_code == 201
    return response.json()


def _submit(client, stocktake, user):
    response = client.post(f"/stocktakes/{stocktake['id']}/submit", headers=_auth(user))
    assert response.status_code == 200 and response.json()["status"] == "review"
    return response.json()


def _approve(client, stocktake, user, **payload):
    return client.post(f"/stocktakes/{stocktake['id']}/approve", headers=_auth(user), json=payload)


def _documents(db, stocktake_id):
    return db.query(StockDocument).filter_by(reference_type="stocktake", reference_id=stocktake_id).all()


@pytest.mark.parametrize("reviewer_role", ["org_admin", "warehouse_manager"])
def test_sensitive_approval_audits_maker_denial_and_posts_only_once(env, reviewer_role):  # noqa: F811
    client, db, world = env
    org, other_org = world["alpha"], world["beta"]
    maker = org["admin"]
    _threshold(client, org, 500_000)
    _grant(client, org, "stocktake.approve_minor")
    stocktake = _counting(client, org, maker, "برنج", "روغن")
    _count(client, maker, stocktake, "برنج", 46)
    _count(client, maker, stocktake, "روغن", 22)
    review = _submit(client, stocktake, maker)
    assert review["needs_full_approval"] and review["variance_value_total"] == 800_000
    assert review["self_review"] and not review["can_approve"]

    denial = _approve(client, stocktake, maker, note="Ignored fixture note")
    assert denial.status_code == 403
    assert _approve(client, stocktake, org["mgr"]).status_code == 403
    assert _approve(client, stocktake, org["mgr2"]).status_code == 404
    assert _approve(client, stocktake, other_org["admin"]).status_code == 404
    assert client.post("/inventory/movements", headers=_auth(maker), json={
        "movement_type": "stocktake", "warehouse_id": org["tehran"].id, "product_id": org["products"]["برنج"].id,
        "quantity": -4, "reason": "Fixture stock check",
    }).status_code == 422

    set_tenant(db, org["org"].id)
    db.expire_all()
    row = db.get(Stocktake, stocktake["id"])
    assert row.status == "review" and row.approved_by_id is None and row.approval_note is None
    assert all(line.adjustment is None and line.variance_reason is None for line in row.lines)
    assert _documents(db, row.id) == []
    assert [db.get(Inventory, org["inv"][name].id).quantity for name in ("برنج", "روغن")] == [50, 20]
    assert db.query(Notification).filter_by(dedupe_key=f"stocktake:{row.id}").one().kind == "stocktake_review"
    log = db.query(AuditLog).filter_by(target_type="stocktake", target_id=row.id, action="stocktake.approval_denied").one()
    assert log.actor_id == maker.id
    assert log.details == {"reason_code": "separation_of_duties", "request_id": denial.headers["x-request-id"]}
    assert (log.actor_name, log.reason, log.ip, log.user_agent) == (None, None, None, None)

    if reviewer_role == "org_admin":
        reviewer = _checker(db, org)
    else:
        _grant(client, org, "stocktake.approve")
        reviewer = org["mgr"]
    detail = client.get(f"/stocktakes/{row.id}", headers=_auth(reviewer)).json()
    assert detail["can_approve"] and not detail["self_review"]
    reasons = {str(line["id"]): "loss" if line["variance"] < 0 else "unrecorded" for line in detail["lines"]}
    approved = _approve(client, stocktake, reviewer, reasons=reasons, note="Independent fixture verification")
    assert approved.status_code == 200 and approved.json()["status"] == "approved"
    assert _approve(client, stocktake, reviewer, reasons=reasons).json() == approved.json()
    db.expire_all()
    [document] = _documents(db, row.id)
    assert document.doc_type == "stocktake" and document.posted_by_id == reviewer.id
    assert sorted(move.quantity_change for move in document.movements) == [-4, 2]
    assert all(move.created_by_id == reviewer.id and move.reason for move in document.movements)
    assert [db.get(Inventory, org["inv"][name].id).quantity for name in ("برنج", "روغن")] == [46, 22]
    posted = db.query(DomainEvent).filter_by(event_type="stock.document.posted", aggregate_id=document.id).one()
    assert posted.payload["reference_id"] == row.id
    approval_log = db.query(AuditLog).filter_by(target_type="stocktake", target_id=row.id, action="stocktake.approve").one()
    assert approval_log.actor_id == reviewer.id and approval_log.reason == "Independent fixture verification"
    assert db.query(Notification).filter_by(dedupe_key=f"stocktake:{row.id}").one().kind == "stocktake_approved"


@pytest.mark.parametrize("qty", [46, 45])
def test_admin_can_still_close_their_own_minor_stocktake(env, qty):  # noqa: F811
    client, _, world = env
    org = world["alpha"]
    admin = org["admin"]
    _threshold(client, org, 500_000)
    stocktake = _counting(client, org, admin, "برنج")
    _count(client, admin, stocktake, "برنج", qty)
    review = _submit(client, stocktake, admin)
    assert review["self_review"] and not review["needs_full_approval"] and review["can_approve"]
    assert _approve(client, stocktake, admin).status_code == 200


@pytest.mark.parametrize("revision", ["overwrite", "recount", "added_line"])
def test_changing_current_counter_keeps_original_maker_ineligible(env, revision):  # noqa: F811
    client, db, world = env
    org = world["alpha"]
    maker, current = org["admin"], org["mgr"]
    checker = _checker(db, org)
    _threshold(client, org, 200_000)
    stocktake = _counting(client, org, checker, "برنج")
    _count(client, current, stocktake, "برنج", 40)
    if revision == "added_line":
        response = client.post(f"/stocktakes/{stocktake['id']}/lines", headers=_auth(maker), json={
            "product_id": org["products"]["چای"].id, "counted_qty": 3,
        })
        assert response.status_code == 200
        stocktake = response.json()
        _count(client, current, stocktake, "چای", 4)
    else:
        first = _count(client, maker, stocktake, "برنج", 41)
        if revision == "recount":
            _submit(client, first, current)
            response = client.post(f"/stocktakes/{first['id']}/recount", headers=_auth(checker),
                                   json={"line_ids": [first["lines"][0]["id"]]})
            assert response.status_code == 200
        _count(client, current, first, "برنج", 42)
    _submit(client, stocktake, current)
    assert _approve(client, stocktake, maker).status_code == 403
    assert _approve(client, stocktake, checker).status_code == 200


def test_submitting_a_sensitive_count_requires_a_different_checker_after_recount(env):  # noqa: F811
    client, db, world = env
    org = world["alpha"]
    maker, counter = org["admin"], org["mgr"]
    checker = _checker(db, org)
    _threshold(client, org, 500_000)
    stocktake = _counting(client, org, checker, "برنج")
    _count(client, counter, stocktake, "برنج", 40)
    review = _submit(client, stocktake, maker)
    assert review["self_review"] and not review["can_approve"]
    assert _approve(client, stocktake, maker).status_code == 403
    response = client.post(f"/stocktakes/{stocktake['id']}/recount", headers=_auth(checker),
                           json={"line_ids": [review["lines"][0]["id"]]})
    assert response.status_code == 200
    _count(client, counter, stocktake, "برنج", 49)
    assert _submit(client, stocktake, counter)["variance_value_total"] is None
    review = client.get(f"/stocktakes/{stocktake['id']}", headers=_auth(checker)).json()
    assert review["variance_value_total"] == 100_000 and review["needs_full_approval"]
    assert _approve(client, stocktake, maker).status_code == 403
    assert _approve(client, stocktake, checker).status_code == 200


@pytest.mark.parametrize("when", ["before_submit", "after_submit", "old_review", "temporarily_lowered"])
def test_raising_limit_cannot_downgrade_a_pending_sensitive_count(env, when):  # noqa: F811
    client, db, world = env
    org = world["alpha"]
    maker = org["admin"]
    checker = _checker(db, org)
    _threshold(client, org, 2_000_000 if when == "temporarily_lowered" else 500_000)
    if when == "old_review":
        stocktake = Stocktake(code="ST-FIXTURE", warehouse_id=org["tehran"].id, status="review", scope="partial",
                              created_by_id=maker.id, submitted_by_id=maker.id)
        stocktake.lines.append(StocktakeLine(product_id=org["products"]["برنج"].id, product_name="برنج", unit_price=100_000,
                                             counted_qty=40, expected_qty=50, counted_by_id=maker.id))
        db.add(stocktake)
        db.commit()
        stocktake = {"id": stocktake.id}
    else:
        stocktake = _counting(client, org, maker, "برنج")
        _count(client, maker, stocktake, "برنج", 40)
        if when in ("after_submit", "temporarily_lowered"):
            review = _submit(client, stocktake, maker)
            if when == "temporarily_lowered":
                assert review["can_approve"]
                _threshold(client, org, 500_000)
    _threshold(client, org, 2_000_000)
    if when == "before_submit":
        _submit(client, stocktake, maker)
    review = client.get(f"/stocktakes/{stocktake['id']}", headers=_auth(maker)).json()
    assert review["needs_full_approval"] and review["approval_threshold"] == 500_000
    assert not review["can_approve"] and _approve(client, stocktake, maker).status_code == 403
    assert _approve(client, stocktake, checker).status_code == 200


def test_failed_second_movement_rolls_back_and_review_can_be_retried(env, monkeypatch):  # noqa: F811
    client, db, world = env
    org = world["alpha"]
    _threshold(client, org, 500_000)
    stocktake = _counting(client, org, org["mgr"], "برنج", "روغن")
    _count(client, org["mgr"], stocktake, "برنج", 46)
    _count(client, org["mgr"], stocktake, "روغن", 22)
    _submit(client, stocktake, org["mgr"])
    original = stock_ledger.record
    attempts = 0

    def fail_second(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 2:
            raise ConflictError("Fixture posting failure")
        return original(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(stock_ledger, "record", fail_second)
        assert _approve(client, stocktake, org["admin"]).status_code == 400
    assert attempts == 2
    set_tenant(db, org["org"].id)
    db.expire_all()
    row = db.get(Stocktake, stocktake["id"])
    assert row.status == "review" and all(line.adjustment is None for line in row.lines)
    assert [db.get(Inventory, org["inv"][name].id).quantity for name in ("برنج", "روغن")] == [50, 20]
    assert _documents(db, row.id) == []
    assert _approve(client, stocktake, org["admin"]).status_code == 200
    db.expire_all()
    assert len(_documents(db, row.id)) == 1
