"""Authorization matrix using synthetic orders and proof-of-delivery records."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy.exc import OperationalError

from app.core import storage
from app.core.security import create_access_token
from app.core.tenancy import set_tenant
from app.models import AuditLog, Order, Organization, RoleEnum, User, Warehouse
from app.models_productivity import DeliveryAttempt, DeliveryEvidence
from app.routers import reports
from app.services import audit_service, delivery_service, notification_service
from app.tasks import build_report_file


PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def _auth(user):
    return {"Authorization": f"Bearer {create_access_token(user.username, user.id, timedelta(minutes=5))}"}


def _user(db, username, role, warehouse_id=None):
    user = User(username=username, email=f"{username}@example.com", role=role, warehouse_id=warehouse_id, hashed_password="fixture")
    db.add(user)
    db.flush()
    return user


def _order(db, admin, label, warehouse_id, driver_id=None):
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    order = Order(tracking_code=f"LT-FIXTURE-{label}", status="pending", priority=False, size="m",
                  delivery_window_start=now, delivery_window_end=now + timedelta(hours=4),
                  destination_city="Tehran", warehouse_id=warehouse_id, recipient_name=f"Fixture recipient {label}",
                  driver_id=driver_id, delivery_attempt_count=1)
    db.add(order)
    db.flush()
    attempt = DeliveryAttempt(order_id=order.id, attempt_no=1, outcome="failed", recipient_name=f"Fixture proof {label}",
                              driver_id=driver_id)
    db.add(attempt)
    db.commit()
    proof = delivery_service.save_photo(db, admin, order.id, 1, PNG, "door", "left_at_door")
    notification_service.order_event(db, order, "failed", None, None)
    db.commit()
    return SimpleNamespace(id=order.id, code=order.tracking_code, evidence_id=proof["evidence"][0]["id"])


@pytest.fixture()
def world(api_env, monkeypatch, tmp_path):
    monkeypatch.setattr(storage, "MEDIA_ROOT", tmp_path)
    client, sessions = api_env
    with sessions() as db:
        org = Organization(name="Fixture org", slug="scope-fixture")
        db.add(org)
        db.commit()
        set_tenant(db, org.id)
        warehouse_a = Warehouse(name="Fixture A", province="Tehran", city="Tehran")
        warehouse_b = Warehouse(name="Fixture B", province="Tehran", city="Tehran")
        db.add_all([warehouse_a, warehouse_b])
        db.flush()
        admin = _user(db, "scope-admin", RoleEnum.ORG_ADMIN)
        manager = _user(db, "scope-manager", RoleEnum.WAREHOUSE_MANAGER, warehouse_a.id)
        manager_b = _user(db, "scope-manager-b", RoleEnum.WAREHOUSE_MANAGER, warehouse_b.id)
        unassigned = _user(db, "scope-manager-no-origin", RoleEnum.WAREHOUSE_MANAGER)
        driver = _user(db, "scope-driver", RoleEnum.DRIVER)
        actor_headers = {name: _auth(user) for name, user in (
            ("admin", admin), ("manager", manager), ("manager_b", manager_b), ("unassigned", unassigned), ("driver", driver),
        )}
        own = _order(db, admin, "A", warehouse_a.id, driver.id)
        other = _order(db, admin, "B", warehouse_b.id)
        legacy = _order(db, admin, "OLD", None, driver.id)
        org_id, manager_id, admin_id, other_warehouse_id = org.id, manager.id, admin.id, warehouse_b.id
        set_tenant(db, None)
        second = Organization(name="Another fixture org", slug="scope-second-fixture")
        db.add(second)
        db.commit()
        set_tenant(db, second.id)
        warehouse_c = Warehouse(name="Fixture C", province="Tehran", city="Tehran")
        db.add(warehouse_c)
        db.flush()
        second_admin = _user(db, "scope-admin-second", RoleEnum.ORG_ADMIN)
        foreign = _order(db, second_admin, "C", warehouse_c.id)
        actor_headers["foreign_admin"] = _auth(second_admin)
    return SimpleNamespace(client=client, sessions=sessions, headers=actor_headers, org_id=org_id, manager_id=manager_id,
                           admin_id=admin_id, other_warehouse_id=other_warehouse_id, orders={
                               "own": own, "other": other, "legacy": legacy, "foreign": foreign,
                           })


def _get(world, actor, path, **params):
    return world.client.get(path, headers=world.headers[actor], params=params)


@pytest.mark.parametrize(("actor", "visible"), [
    ("manager", "own"), ("manager_b", "other"), ("unassigned", None),
    ("admin", ("own", "other", "legacy")), ("foreign_admin", "foreign"),
])
def test_order_indexes_and_aggregates_use_origin(world, actor, visible):
    names = (visible,) if isinstance(visible, str) else visible or ()
    expected = {world.orders[name].id for name in names}
    page = _get(world, actor, "/orders/page", q="LT-FIXTURE")
    assert page.status_code == 200
    assert page.json()["total"] == len(expected)
    assert {row["id"] for row in page.json()["items"]} == expected
    assert {row["id"] for row in _get(world, actor, "/orders/").json()} == expected
    assert {row["order_id"] for row in _get(world, actor, "/map/orders").json()["orders"]} == expected
    dashboard = _get(world, actor, "/orders/stats/summary").json()
    assert dashboard["metrics"]["total_orders"] == len(expected)
    assert {row["id"] for row in dashboard["recent_orders"]} == expected
    assert _get(world, actor, "/reports/stats").json()["total_orders"] == len(expected)


@pytest.mark.parametrize(("actor", "visible", "hidden"), [
    ("manager", "own", ("other", "legacy", "foreign")),
    ("unassigned", None, ("own", "legacy")),
    ("admin", "legacy", ("foreign",)),
    ("foreign_admin", "foreign", ("own",)),
])
def test_order_pod_and_nested_files_follow_same_scope(world, actor, visible, hidden):
    for label in (*hidden, *((visible,) if visible else ())):
        order = world.orders[label]
        prefix = f"/orders/{order.id}"
        allowed = label == visible
        for suffix in ("", "/timeline", "/route", "/attempts", "/attempts/1/evidence",
                       f"/attempts/1/evidence/{order.evidence_id}/file", "/attempts/1/photo"):
            response = _get(world, actor, prefix + suffix)
            assert response.status_code == (200 if allowed else 404), (actor, label, suffix, response.text)
            assert response.headers["cache-control"] == "no-store"
            if not allowed:
                assert order.code not in response.text and "Fixture proof" not in response.text
            elif suffix.endswith(("/photo", "/file")):
                assert response.content == PNG
    own, other = world.orders["own"], world.orders["other"]
    if actor == "manager":
        prefix = f"/orders/{own.id}/attempts/1/evidence"
        mismatch = _get(world, actor, f"{prefix}/{other.evidence_id}/file")
        absent = _get(world, actor, f"{prefix}/999999/file")
        assert mismatch.status_code == absent.status_code == 404
        assert {k: v for k, v in mismatch.json().items() if k != "request_id"} == {
            k: v for k, v in absent.json().items() if k != "request_id"
        }


def test_file_access_audits_without_recording_denied_target(world):
    own, other = world.orders["own"], world.orders["other"]
    for order, status in ((own, 200), (other, 404)):
        response = _get(world, "manager", f"/orders/{order.id}/attempts/1/evidence/{order.evidence_id}/file")
        assert response.status_code == status
    with world.sessions() as db:
        set_tenant(db, world.org_id)
        logs = db.query(AuditLog).filter(AuditLog.actor_id == world.manager_id).order_by(AuditLog.id).all()
        view, denial = logs
        assert (view.action, view.target_id, view.details) == (
            "order.delivery_photo_view", own.id, {"attempt_no": 1, "evidence_id": own.evidence_id},
        )
        assert view.target_label is None
        assert denial.action == "order.delivery_photo_denied"
        assert (denial.target_id, denial.target_label, denial.details) == (None, None, None)


def test_staff_download_fails_closed_if_audit_unavailable(world, monkeypatch):
    def unavailable(*_args, **_kwargs):
        raise OperationalError(None, None, RuntimeError("fixture audit failure"))

    monkeypatch.setattr(audit_service, "log", unavailable)
    own = world.orders["own"]
    response = _get(world, "manager", f"/orders/{own.id}/attempts/1/photo")
    assert response.status_code == 503
    assert response.content != PNG and "fixture audit failure" not in response.text
    assert response.headers["cache-control"] == "no-store"


def test_denied_writes_do_not_change_orders_or_proof(world, tmp_path):
    for label in ("other", "legacy", "foreign"):
        order_id = world.orders[label].id
        prefix = f"/orders/{order_id}"
        status = world.client.put(f"{prefix}/status", json={"order_status": "canceled"}, headers=world.headers["manager"])
        upload = world.client.post(f"{prefix}/attempts/1/photo", data={"delivery_method": "left_at_door"},
                                   files={"file": ("fixture.png", PNG, "image/png")}, headers=world.headers["manager"])
        assert status.status_code == upload.status_code == 404
    own = world.orders["own"].id
    upload = world.client.post(f"/orders/{own}/attempts/1/photo", data={"delivery_method": "left_at_door"},
                               files={"file": ("fixture.png", PNG, "image/png")}, headers=world.headers["manager"])
    assert upload.status_code == 403
    with world.sessions() as db:
        set_tenant(db, world.org_id)
        assert {o.status for o in db.query(Order)} == {"pending"}
        assert db.query(DeliveryEvidence).count() == 3
    assert len(list(tmp_path.rglob("*.png"))) == len(world.orders)


def test_search_saved_filters_notices_and_legacy_review(world):
    own, other, legacy, foreign = (world.orders[key] for key in ("own", "other", "legacy", "foreign"))
    assert _get(world, "manager", "/search", q=own.code).json()["exact"]["id"] == own.id
    for order in (other, legacy, foreign):
        assert _get(world, "manager", "/search", q=order.code).json()["groups"] == []
        assert _get(world, "manager", "/scan/resolve", code=order.code).status_code == 404
    view = world.client.post("/saved-views", headers=world.headers["manager"], json={
        "page_key": "orders", "name": "Fixture view", "filters": {"q": other.code},
    })
    assert view.status_code == 201
    assert _get(world, "manager", "/orders/page", **view.json()["filters"]).json()["total"] == 0
    notifications = _get(world, "manager", "/notifications/").json()
    assert notifications["unread_count"] == 1
    assert notifications["items"][0]["link"] == f"/app/orders?order={own.id}"
    for actor, count in (("admin", 1), ("manager", 0), ("unassigned", 0)):
        page = _get(world, actor, "/orders/page", view="unassigned_warehouse").json()
        assert page["total"] == count
        assert [row["id"] for row in page["items"]] == ([legacy.id] if count else [])
    for actor in ("admin", "manager"):
        cards = _get(world, actor, "/action-center").json()["cards"]
        review = [card for card in cards if card["key"] == "orders_missing_warehouse"]
        assert len(review) == (1 if actor == "admin" else 0)
        if review:
            assert review[0]["count"] == 1
            assert review[0]["link"] == "/app/orders?view=unassigned_warehouse"


def test_bulk_preview_and_alternate_order_paths(world):
    own, other = world.orders["own"], world.orders["other"]
    absent = 999999
    for dry_run in (True, False):
        result = world.client.post("/orders/bulk", headers=world.headers["manager"], json={
            "action": "assign", "ids": [own.id, other.id, absent], "dry_run": dry_run,
        }).json()["results"]
        allowed, hidden, missing = result
        assert allowed["label"] == own.code
        assert hidden["label"] == str(other.id)
        assert hidden["status"] == missing["status"] == "unauthorized"
        assert hidden["reason"] == missing["reason"]
    for template in ("/dispatch/orders/{}/suggestions", "/shipping/orders/{}/packing-slip", "/orders/{}/rating",
                     "/orders/{}/customer-requests"):
        path = template.format(other.id)
        response = _get(world, "manager", path)
        assert response.status_code == 404, (path, response.text)


def test_report_rows_and_ready_artifacts_remain_scoped(world, monkeypatch):
    own, other, legacy, foreign = world.orders.values()
    params = {"ids": [own.id, other.id, legacy.id, foreign.id]}
    with world.sessions() as db:
        set_tenant(db, world.org_id)
        manager = db.get(User, world.manager_id)
        scoped = build_report_file(db, world.org_id, manager, "orders", "csv", params)
        org_wide = build_report_file(db, world.org_id, db.get(User, world.admin_id), "orders", "csv", params)
    old = {key: value for key, value in org_wide.items() if key != "scope"}
    ready = {"scoped": scoped, "wide": org_wide, "old": old}
    monkeypatch.setattr(reports, "AsyncResult", lambda task_id, **_: SimpleNamespace(state="SUCCESS", result=ready[task_id]))
    download = _get(world, "manager", "/reports/task-result/scoped")
    assert download.status_code == 200
    assert download.headers["cache-control"] == "no-store"
    assert own.code in download.content.decode("utf-8-sig")
    assert all(order.code not in download.content.decode("utf-8-sig") for order in (other, legacy, foreign))
    for actor, task in (("manager", "wide"), ("manager", "old"), ("manager_b", "scoped"),
                        ("unassigned", "scoped"), ("foreign_admin", "scoped")):
        assert _get(world, actor, f"/reports/task-status/{task}").status_code == 404
        assert _get(world, actor, f"/reports/task-result/{task}").status_code == 404
    assert legacy.code in _get(world, "admin", "/reports/task-result/old").content.decode("utf-8-sig")
    with world.sessions() as db:
        set_tenant(db, world.org_id)
        db.get(User, world.manager_id).warehouse_id = world.other_warehouse_id
        db.commit()
    assert _get(world, "manager", "/reports/task-result/scoped").status_code == 404


def test_order_linked_ticket_and_attachment_inherit_origin(world):
    for label in ("own", "other", "legacy"):
        order = world.orders[label]
        created = world.client.post("/tickets/", headers=world.headers["admin"],
                                    data={"category": "technical", "body": "Fixture ticket", "order_id": order.id},
                                    files={"file": ("fixture.png", PNG, "image/png")})
        assert created.status_code == 201
        ticket = created.json()
        path = f"/tickets/{ticket['id']}"
        attachment = f"{path}/messages/{ticket['messages'][0]['id']}/attachment"
        detail = _get(world, "manager", path)
        media = _get(world, "manager", attachment)
        assert detail.status_code == media.status_code == (200 if label == "own" else 404)
        if label == "own":
            assert media.content == PNG
        else:
            assert order.code not in detail.text and media.content != PNG
    rows = _get(world, "manager", "/tickets/").json()
    assert [row["order_id"] for row in rows] == [world.orders["own"].id]


def test_legacy_proof_stays_in_admin_review_even_if_assigned_to_driver(world):
    own, legacy = world.orders["own"], world.orders["legacy"]
    assert _get(world, "driver", f"/orders/{own.id}/attempts/1/photo").status_code == 200
    assert _get(world, "driver", f"/orders/{legacy.id}/attempts/1/photo").status_code == 404
