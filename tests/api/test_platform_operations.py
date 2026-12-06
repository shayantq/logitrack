"""
مرحله ۴ راهنمای عملیات (docs/operations-guide.md): تعلیق مرحله‌ای، پلن و سقف، سهمیه خروجی، دسترسی موقت پشتیبانی،
پرچم قابلیت، خروجی داده و چرخه خروج سازمان.
"""
import csv
import io
import zipfile
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import SQLAlchemyError

from app.core import storage
from app.core.security import create_access_token
from app.core.tenancy import set_tenant
from app.main import app
from app.models import AuditLog, Customer, Order, Organization, Product, RoleEnum, StockMovement, User, Vehicle
from app.models_productivity import SupportAccessGrant, TenantExport
from app.services import audit_service, platform_service, stock_ledger
from app.services.exceptions import ForbiddenError
from tests.factories import default_warehouse


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _auth(user) -> dict:
    return {"Authorization": f"Bearer {create_access_token(user.username, user.id, timedelta(minutes=5))}"}


@pytest.mark.parametrize(("resource", "private_fields"), [
    ("users", {"email", "mobile", "username"}),
    ("profile", {"phone", "contact_name", "contact_mobile", "contact_email", "address", "postal_code"}),
])
def test_platform_ordinary_schema_omits_contact_fields(resource, private_fields):
    from app.main import app

    spec = app.openapi()
    route = spec["paths"]["/platform/organizations/{organization_id}/" + resource]["get"]
    schema = route["responses"]["200"]["content"]["application/json"]["schema"]
    model = schema.get("items", schema)["$ref"].rsplit("/", 1)[-1]
    assert private_fields.isdisjoint(spec["components"]["schemas"][model]["properties"])


def _world(db, slug):
    org = Organization(name=f"سازمان {slug}", slug=slug)
    db.add(org)
    db.commit()
    set_tenant(db, org.id)
    warehouse = default_warehouse(db, org.id)
    admin = User(username=f"{slug}_adm", email=f"{slug}@x.io", role=RoleEnum.ORG_ADMIN, hashed_password="hash-secret", full_name="ادمین")
    driver = User(username=f"{slug}_drv", email=f"{slug}d@x.io", role=RoleEnum.DRIVER, hashed_password="x", full_name="علی", driver_code=f"D{slug}", driver_status="approved")
    db.add_all([admin, driver])
    db.commit()
    vehicle = Vehicle(license_plate=f"11{slug[:1]}111-11", type="van", capacity_kg=1000, driver_id=driver.id, status="available")
    product = Product(name="برنج", sku=f"RICE-{slug}", barcode=f"6260{slug}", price=1000, weight_kg=1)
    db.add_all([vehicle, product])
    db.commit()
    inventory = stock_ledger.lock_bucket(db, product.id, warehouse.id, "available", organization_id=org.id)
    document = stock_ledger.new_document(db, "receipt", organization_id=org.id, warehouse_id=warehouse.id, note="اولیه")
    stock_ledger.record(db, inventory, 100, "receipt", document=document, reason="اولیه")
    db.commit()
    return SimpleNamespace(org=org, warehouse=warehouse, admin=admin, driver=driver, vehicle=vehicle, product=product)


@pytest.fixture()
def env(api_env, tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "MEDIA_ROOT", tmp_path)
    client, Session = api_env
    db = Session()
    a = _world(db, "alpha")
    b = _world(db, "beta")
    set_tenant(db, None)
    root = User(username="root", email="r@x.io", role=RoleEnum.PLATFORM_ADMIN, hashed_password="x")
    support = User(username="sup", email="s@x.io", role=RoleEnum.PLATFORM_SUPPORT, hashed_password="x")
    db.add_all([root, support])
    db.commit()
    set_tenant(db, a.org.id)
    yield SimpleNamespace(client=client, db=db, Session=Session, a=a, b=b, root=root, support=support, media=tmp_path)
    db.close()


def _order(env, w=None, **extra):
    w = w or env.a
    start = _now() - timedelta(hours=1)
    return env.client.post("/orders/", headers=_auth(w.admin), json={
        "items": [{"product_id": w.product.id, "quantity": 1}], "customer": {"name": "مریم احمدی", "mobile": "09121112233"},
        "destination_province": "تهران", "destination_city": "تهران", "destination_address": "خیابان آزادی پلاک ۱", "size": "m",
        "vehicle_id": w.vehicle.id, "warehouse_id": w.warehouse.id, "delivery_window_start": start.isoformat() + "Z",
        "delivery_window_end": (start + timedelta(hours=8)).isoformat() + "Z", **extra})


def _suspend(env, org=None, slug=None, user=None):
    org = org or env.a.org
    return env.client.post(f"/platform/organizations/{org.id}/suspend", headers=_auth(user or env.root), json={"reason": "بدهی معوق", "confirm_slug": slug or org.slug})


# ---------------------------------------------------------------------------
# تعلیق
# ---------------------------------------------------------------------------
def test_suspension_needs_typed_slug_and_blocks_only_new_work(env):
    assert _suspend(env, slug="beta").status_code == 400
    assert _suspend(env, user=env.support).status_code == 403
    active = _order(env).json()
    assert _suspend(env).status_code == 200
    assert _order(env).status_code == 403
    staff = env.client.post("/auth/", headers=_auth(env.a.admin), json={"username": "during_stop", "email": "ds@x.io", "role": "driver", "password": "Secret-pass-123"})
    assert staff.status_code == 403                                                                  # مسیر auth هم کار تازه را نمی‌گذراند
    assert env.client.get("/orders/", headers=_auth(env.a.admin)).status_code == 200                 # خواندن آزاد است
    url = f"/orders/{active['id']}/status"
    assert env.client.put(url, headers=_auth(env.a.driver), json={"order_status": "picked_up"}).status_code == 200   # سفر تمام می‌شود
    assert env.client.put(url, headers=_auth(env.a.driver), json={"order_status": "in_transit"}).status_code == 200
    assert env.client.put(url, headers=_auth(env.a.driver), json={"order_status": "delivered"}).status_code == 200
    assert _order(env, env.b).status_code == 201                                                     # سازمان دیگر اثر نمی‌گیرد
    me = env.client.get("/users/me", headers=_auth(env.a.admin)).json()
    assert me["organization"]["suspended"] is True
    assert env.client.post(f"/platform/organizations/{env.a.org.id}/resume", headers=_auth(env.root), json={"reason": "پرداخت شد"}).status_code == 200
    assert _order(env).status_code == 201
    env.db.expire_all()
    assert env.db.query(AuditLog).filter(AuditLog.action == "platform.org_suspend").execution_options(skip_tenant_filter=True).one().reason == "بدهی معوق"


def test_deactivation_also_needs_typed_slug(env):
    url = f"/platform/organizations/{env.b.org.id}"
    assert env.client.patch(url, headers=_auth(env.root), json={"is_active": False}).status_code == 400
    assert env.client.patch(url, headers=_auth(env.root), json={"is_active": False, "confirm_slug": "beta"}).status_code == 200
    assert env.client.patch(url, headers=_auth(env.root), json={"is_active": True}).status_code == 200


# ---------------------------------------------------------------------------
# پلن
# ---------------------------------------------------------------------------
def _plan(env, plan, org=None):
    org = org or env.a.org
    return env.client.put(f"/platform/organizations/{org.id}/plan", headers=_auth(env.root), json={"plan_id": plan, "reason": "درخواست مشتری"})


def test_existing_organizations_keep_everything_on_enterprise(env):
    res = env.client.get(f"/platform/organizations/{env.a.org.id}/plan", headers=_auth(env.support))
    assert res.json()["plan_id"] == "enterprise" and {r["key"] for r in res.json()["resources"]} == {"warehouses", "drivers", "orders", "users"}
    assert set(env.client.get("/users/me", headers=_auth(env.a.admin)).json()["plan_modules"]) >= {"reorder", "stocktake"}


def test_downgrade_has_grace_and_never_breaks_open_work(env):
    open_order = _order(env).json()
    res = _plan(env, "basic")
    assert res.status_code == 200 and res.json()["grace_until"] and res.json()["version"] == 2
    assert _order(env).status_code == 201                                                            # در مهلت
    assert env.client.get("/users/me", headers=_auth(env.a.admin)).json()["plan_modules"] == []
    org = env.db.get(Organization, env.a.org.id)
    org.plan_grace_until = _now() - timedelta(minutes=1)
    env.db.query(Organization).filter(Organization.id == org.id).update({"plan_grace_until": org.plan_grace_until})
    env.db.commit()
    assert env.client.put(f"/orders/{open_order['id']}/status", headers=_auth(env.a.driver), json={"order_status": "picked_up"}).status_code == 200
    # سقف پایه ۵۰۰ سفارش است؛ با سقف کوچک‌تر تست می‌کنیم
    original = platform_service.PLANS["basic"]["orders"]
    platform_service.PLANS["basic"]["orders"] = 2
    try:
        blocked = _order(env)
        assert blocked.status_code == 400 and "سقف" in blocked.json()["detail"]
    finally:
        platform_service.PLANS["basic"]["orders"] = original


def test_user_limit_blocks_only_new_staff(env):
    original = platform_service.PLANS["enterprise"]["users"]
    platform_service.PLANS["enterprise"]["users"] = 1
    try:
        res = env.client.post("/auth/", headers=_auth(env.a.admin), json={"username": "new_staff", "email": "n@x.io", "full_name": "کارمند تازه", "role": "warehouse_manager", "password": "Secret-pass-123", "warehouse_id": env.a.warehouse.id})
        assert res.status_code == 400 and "سقف" in res.json()["detail"]
    finally:
        platform_service.PLANS["enterprise"]["users"] = original


# ---------------------------------------------------------------------------
# سهمیه خروجی
# ---------------------------------------------------------------------------
def test_report_quota_is_per_organization(env, monkeypatch):
    from app.routers import reports
    reports.report_quota.reset()
    calls = []
    monkeypatch.setattr(reports.generate_report_task, "delay", lambda *a, **k: calls.append(a) or SimpleNamespace(id="t1"))
    url = "/reports/export/inventory/excel"
    for _ in range(reports.report_quota.max_requests):
        assert env.client.post(url, headers=_auth(env.a.admin)).status_code == 202
    assert env.client.post(url, headers=_auth(env.a.admin)).status_code == 429
    assert env.client.post(url, headers=_auth(env.b.admin)).status_code == 202
    reports.report_quota.reset()


# ---------------------------------------------------------------------------
# دسترسی موقت پشتیبانی
# ---------------------------------------------------------------------------
def test_support_access_is_temporary_reason_bound_and_audited(env):
    _order(env)
    url = f"/platform/organizations/{env.a.org.id}/support-access"
    view = f"/platform/organizations/{env.a.org.id}/support-view"
    assert env.client.get(view, headers=_auth(env.support)).status_code == 403
    assert env.client.post(url, headers=_auth(env.support), json={"user_id": env.support.id, "reason": "بررسی تیکت", "minutes": 30}).status_code == 403
    assert env.client.post(url, headers=_auth(env.root), json={"user_id": env.a.admin.id, "reason": "بررسی تیکت", "minutes": 30}).status_code == 400
    grant = env.client.post(url, headers=_auth(env.root), json={"user_id": env.support.id, "reason": "بررسی تیکت", "minutes": 30}).json()
    res = env.client.get(view, headers=_auth(env.support))
    assert res.status_code == 200 and len(res.json()["orders"]) == 1
    assert "09121112233" not in res.text and "مریم" not in res.text
    assert env.client.get(f"/platform/organizations/{env.b.org.id}/support-view", headers=_auth(env.support)).status_code == 403
    env.db.expire_all()
    assert env.db.query(AuditLog).filter(AuditLog.action == "platform.support_view", AuditLog.organization_id == env.a.org.id).execution_options(skip_tenant_filter=True).count() == 1
    assert env.client.post(f"/platform/support-access/{grant['id']}/revoke", headers=_auth(env.root)).status_code == 200
    assert env.client.get(view, headers=_auth(env.support)).status_code == 403


def test_expired_support_access_stops_working(env):
    url = f"/platform/organizations/{env.a.org.id}/support-access"
    assert env.client.post(url, headers=_auth(env.root), json={"user_id": env.support.id, "reason": "بررسی تیکت", "minutes": 241}).status_code == 422
    assert env.client.post(url, headers=_auth(env.root), json={"user_id": env.support.id, "reason": "بررسی تیکت", "minutes": 1}).status_code == 200
    env.db.execute(__import__("sqlalchemy").text("UPDATE support_access_grants SET expires_at = :t"), {"t": _now() - timedelta(minutes=1)})
    env.db.commit()
    assert env.client.get(f"/platform/organizations/{env.a.org.id}/support-view", headers=_auth(env.support)).status_code == 403


@pytest.fixture()
def contacts(env):
    set_tenant(env.db, None)
    env.a.org.contact_name = "مسئول نمونه"
    env.a.org.contact_email = "alpha-contact@example.com"
    # NANPA 555-0100 through 555-0199 are reserved fictitious phone numbers.
    env.a.org.contact_mobile = "12025550101"
    env.a.org.phone = "+1-202-555-0102"
    env.a.org.address = "نشانی نمونه جهت آزمون"
    env.a.org.postal_code = "0000000000"
    env.a.admin.email = "alpha-admin@example.com"
    env.a.driver.email = "alpha-driver@example.com"
    env.b.admin.email = "beta-admin@example.com"
    env.a.admin.mobile = "12025550103"
    env.b.admin.mobile = "12025550104"
    env.db.commit()
    return env


def _grant(env, *, user=None, org=None, scope="contacts"):
    org = org or env.a.org
    response = env.client.post(
        f"/platform/organizations/{org.id}/support-access", headers=_auth(env.root),
        json={"user_id": (user or env.root).id, "scope": scope, "reason": "پیگیری پرونده آزمایشی", "minutes": 30},
    )
    assert response.status_code == 200
    assert response.json()["scope"] == scope
    return response.json()["id"]


def _contacts_url(org):
    return f"/platform/organizations/{org.id}/support-contacts"


def _contact_reads(env):
    env.db.expire_all()
    return env.db.query(AuditLog).filter(AuditLog.action == "platform.support_contacts_view").all()


@pytest.mark.parametrize("staff", ["root", "support"])
@pytest.mark.parametrize("has_grant", [False, True])
def test_ordinary_platform_views_only_serialize_operational_fields(contacts, staff, has_grant):
    env = contacts
    user = getattr(env, staff)
    if has_grant:
        _grant(env, user=user)
    headers = _auth(user)
    base = f"/platform/organizations/{env.a.org.id}"
    users = env.client.get(f"{base}/users", headers=headers)
    profile = env.client.get(f"{base}/profile", headers=headers)
    assert users.status_code == profile.status_code == 200
    assert users.headers["cache-control"] == profile.headers["cache-control"] == "no-store"
    assert {row["id"] for row in users.json()} == {env.a.admin.id, env.a.driver.id}
    assert all(set(row) == {"id", "full_name", "role", "is_active", "driver_code", "city"} for row in users.json())
    assert set(profile.json()) == {
        "id", "name", "legal_name", "business_type", "province", "city", "employee_count", "monthly_order_volume",
        "warehouse_count", "fleet_size", "updated_at", "has_logo",
    }
    assert not _contact_reads(env)


@pytest.mark.parametrize("scenario", ["none", "expired", "revoked", "other_org", "other_user", "operations", "future"])
def test_platform_contacts_require_a_current_grant_for_actor_org_and_scope(contacts, scenario):
    env = contacts
    grant_id = 1
    if scenario != "none":
        grant_id = _grant(env, org=env.b.org if scenario == "other_org" else env.a.org,
                          user=env.support if scenario == "other_user" else env.root,
                          scope="operations" if scenario == "operations" else "contacts")
        if scenario in ("expired", "future"):
            grant = env.db.get(SupportAccessGrant, grant_id)
            if scenario == "expired":
                grant.expires_at = _now() - timedelta(seconds=1)
            else:
                grant.created_at = _now() + timedelta(minutes=1)
            env.db.commit()
        if scenario == "revoked":
            response = env.client.post(f"/platform/support-access/{grant_id}/revoke", headers=_auth(env.root))
            assert response.status_code == 200
            assert response.json()["scope"] == "contacts" and response.json()["active"] is False
    response = env.client.get(_contacts_url(env.a.org), headers=_auth(env.root))
    assert response.status_code == 403
    assert response.headers["cache-control"] == "no-store"
    assert set(response.json()) <= {"detail", "code", "retryable", "request_id"}
    assert env.a.org.contact_email not in response.text and env.a.admin.mobile not in response.text
    status_check = env.client.head(f"{_contacts_url(env.a.org)}/{grant_id}", headers=_auth(env.root))
    assert status_check.status_code == 403 and status_check.content == b""
    assert status_check.headers["cache-control"] == "no-store"
    assert not _contact_reads(env)


@pytest.mark.parametrize("staff", ["root", "support"])
def test_scoped_contact_read_returns_only_same_org_and_records_reason(contacts, staff, caplog):
    env = contacts
    user = getattr(env, staff)
    grant_id = _grant(env, user=user)
    headers = _auth(user)
    response = env.client.get(_contacts_url(env.a.org), headers=headers)
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    data = response.json()
    assert data["organization_id"] == env.a.org.id and data["grant_id"] == grant_id
    assert data["organization"] == {
        "contact_name": env.a.org.contact_name, "contact_email": env.a.org.contact_email,
        "contact_mobile": env.a.org.contact_mobile, "phone": env.a.org.phone,
    }
    assert data["users"][0] == {
        "id": env.a.admin.id, "full_name": env.a.admin.full_name, "email": env.a.admin.email, "mobile": env.a.admin.mobile,
    }
    assert {row["id"] for row in data["users"]} == {env.a.admin.id, env.a.driver.id}
    assert env.b.admin.mobile not in response.text
    assert env.client.get(_contacts_url(env.b.org), headers=headers).status_code == 403
    assert env.client.get(f"/platform/organizations/{env.a.org.id}/support-view", headers=headers).status_code == 403
    [audit] = _contact_reads(env)
    assert audit.organization_id == audit.target_id == env.a.org.id
    assert audit.actor_id == user.id and audit.target_type == "organization"
    assert audit.reason == "پیگیری پرونده آزمایشی"
    assert audit.details == {"grant_id": grant_id, "scope": "contacts"}
    assert env.a.org.contact_email not in caplog.text and env.a.admin.mobile not in caplog.text


def test_contact_status_checks_only_the_grant_that_authorized_display(contacts):
    env = contacts
    headers = _auth(env.root)
    grant_id = _grant(env)
    check_url = f"{_contacts_url(env.a.org)}/{grant_id}"
    status_check = env.client.head(check_url, headers=headers)
    assert status_check.status_code == 204 and status_check.content == b""
    assert status_check.headers["cache-control"] == "no-store"
    replacement_id = _grant(env)
    assert env.client.post(f"/platform/support-access/{grant_id}/revoke", headers=headers).status_code == 200
    assert env.client.head(check_url, headers=headers).status_code == 403
    assert env.client.head(f"{_contacts_url(env.a.org)}/{replacement_id}", headers=headers).status_code == 204
    assert not _contact_reads(env)


def test_contacts_are_withheld_if_grant_expires_during_read(contacts, monkeypatch):
    env = contacts
    grant_id = _grant(env)
    expires_at = env.db.get(SupportAccessGrant, grant_id).expires_at
    timestamps = iter([expires_at - timedelta(seconds=1), expires_at - timedelta(seconds=1), expires_at])
    monkeypatch.setattr(platform_service, "_now", lambda: next(timestamps))
    response = env.client.get(_contacts_url(env.a.org), headers=_auth(env.root))
    assert response.status_code == 403 and env.a.org.contact_email not in response.text
    assert not _contact_reads(env)


def test_contacts_are_withheld_if_grant_expires_while_audit_is_committed(contacts, monkeypatch):
    env = contacts
    grant_id = _grant(env)
    expires_at = env.db.get(SupportAccessGrant, grant_id).expires_at
    timestamps = iter([expires_at - timedelta(seconds=1)] * 3 + [expires_at])
    monkeypatch.setattr(platform_service, "_now", lambda: next(timestamps))
    response = env.client.get(_contacts_url(env.a.org), headers=_auth(env.root))
    assert response.status_code == 403 and env.a.org.contact_email not in response.text
    # The authorized database read was audited before expiry prevented delivering the response.
    [audit] = _contact_reads(env)
    assert audit.details["grant_id"] == grant_id


def test_contact_response_is_withheld_if_audit_cannot_be_recorded(contacts, monkeypatch):
    env = contacts
    _grant(env)
    original = audit_service.log

    def fail_contact_read(db, actor, action, summary, **kwargs):
        if action == "platform.support_contacts_view":
            raise ForbiddenError("ثبت ممیزی در دسترس نیست.")
        return original(db, actor, action, summary, **kwargs)

    monkeypatch.setattr(audit_service, "log", fail_contact_read)
    response = env.client.get(_contacts_url(env.a.org), headers=_auth(env.root))
    assert response.status_code == 403 and env.a.org.contact_email not in response.text
    assert not _contact_reads(env)


@pytest.mark.parametrize("resource", ["contacts", "export"])
def test_no_sensitive_response_or_log_payload_when_audit_commit_fails(contacts, monkeypatch, caplog, resource):
    env = contacts
    _grant(env)
    action = "platform.support_contacts_view"
    url = _contacts_url(env.a.org)
    if resource == "export":
        from app import tasks
        monkeypatch.setattr(tasks.export_tenant_task, "delay", lambda *a: None)
        export_id = _export(env)
        url = f"/platform/organizations/{env.a.org.id}/exports/{export_id}/download"
        action = "platform.org_export_download"
    marker = env.a.org.contact_email
    commit = env.Session.class_.commit

    def fail_audit_commit(db):
        if any(isinstance(row, AuditLog) and row.action == action for row in db.new):
            db.flush()
            raise SQLAlchemyError(f"Synthetic database diagnostic containing {marker}")
        return commit(db)

    monkeypatch.setattr(env.Session.class_, "commit", fail_audit_commit)
    response = env.client.get(url, headers=_auth(env.root))
    assert response.status_code == 503 and response.headers["cache-control"] == "no-store"
    assert response.headers["content-type"].startswith("application/json")
    assert marker not in response.text and marker not in caplog.text
    assert "Contact release audit failed" in caplog.text
    assert env.db.query(AuditLog).filter(AuditLog.action == action).count() == 0


def test_unexpected_error_on_contact_route_is_generic_and_not_cacheable(contacts, monkeypatch):
    def fail_read(*args):
        raise RuntimeError("synthetic internal error")

    monkeypatch.setattr(platform_service, "support_contacts", fail_read)
    response = TestClient(app, raise_server_exceptions=False).get(_contacts_url(contacts.a.org), headers=_auth(contacts.root))
    assert response.status_code == 500 and response.headers["cache-control"] == "no-store"
    assert response.json()["code"] == "server_error" and "synthetic internal error" not in response.text


def test_inactive_platform_account_cannot_use_an_existing_contact_grant(contacts):
    env = contacts
    _grant(env, user=env.support)
    headers = _auth(env.support)
    env.support.is_active = False
    env.db.commit()
    response = env.client.get(_contacts_url(env.a.org), headers=headers)
    assert response.status_code == 401 and env.a.org.contact_email not in response.text
    assert not _contact_reads(env)


def test_org_admin_keeps_access_to_own_profile_and_staff_contacts(contacts):
    env = contacts
    # The tenant profile validates domestic phone formats. Use email for this profile check.
    env.a.org.phone = None
    env.a.org.contact_mobile = None
    env.db.commit()
    headers = _auth(env.a.admin)
    profile = env.client.get("/organization/profile", headers=headers)
    users = env.client.get("/users/", headers=headers)
    assert profile.status_code == users.status_code == 200
    assert profile.json()["contact_email"] == env.a.org.contact_email
    assert {row["email"] for row in users.json()} == {env.a.admin.email, env.a.driver.email}
    assert next(row for row in users.json() if row["id"] == env.a.admin.id)["mobile"] == env.a.admin.mobile
    assert env.client.get(_contacts_url(env.a.org), headers=headers).status_code == 403
    assert env.client.get(f"/users/{env.b.admin.id}", headers=headers).status_code == 404


# ---------------------------------------------------------------------------
# پرچم قابلیت
# ---------------------------------------------------------------------------
def _flag(env, **body):
    return env.client.put("/platform/feature-flags/customer_requests", headers=_auth(env.root), json={"reason": "راه‌اندازی تدریجی", **body})


def test_flag_allowlist_and_kill_switch_control_customer_requests(env):
    order = _order(env).json()
    ask = lambda: env.client.post(f"/public/track/{order['tracking_code']}/requests", json={"phone": "2233", "kind": "cancel"})  # noqa: E731
    assert env.client.get("/platform/feature-flags", headers=_auth(env.support)).json()[0]["enabled"] is True
    assert env.client.put("/platform/feature-flags/customer_requests", headers=_auth(env.support), json={"reason": "تغییر پرچم"}).status_code == 403
    assert env.client.put("/platform/feature-flags/unknown", headers=_auth(env.root), json={"reason": "تغییر پرچم"}).status_code == 404
    assert _flag(env, allowlist=[env.b.org.id]).status_code == 200
    assert ask().status_code == 400
    assert _flag(env, allowlist=[env.a.org.id]).status_code == 200
    assert ask().status_code == 200
    assert _flag(env, kill_switch=True).status_code == 200
    second = env.client.post(f"/public/track/{order['tracking_code']}/requests", json={"phone": "2233", "kind": "address_change"})
    assert second.status_code == 400


# ---------------------------------------------------------------------------
# خروجی و خروج سازمان
# ---------------------------------------------------------------------------
def _export(env, org=None):
    org = org or env.a.org
    res = env.client.post(f"/platform/organizations/{org.id}/exports", headers=_auth(env.root), json={"reason": "درخواست مشتری"})
    assert res.status_code == 200, res.text
    db = env.Session()
    set_tenant(db, None)
    platform_service.build_export(db, res.json()["id"])
    db.close()
    return res.json()["id"]


def test_export_contains_only_this_organization_and_no_secrets(env, monkeypatch):
    from app import tasks
    monkeypatch.setattr(tasks.export_tenant_task, "delay", lambda *a: None)
    _order(env)
    _order(env, env.b)
    export_id = _export(env)
    url = f"/platform/organizations/{env.a.org.id}/exports/{export_id}/download"
    assert env.client.get(url, headers=_auth(env.support)).status_code == 403
    assert env.client.get(url, headers=_auth(env.root)).status_code == 403
    _grant(env, scope="operations")
    _grant(env, org=env.b.org)
    _grant(env, user=env.support)
    assert env.client.get(url, headers=_auth(env.support)).status_code == 403
    assert env.client.get(url, headers=_auth(env.root)).status_code == 403
    grant_id = _grant(env)
    res = env.client.get(url, headers=_auth(env.root))
    assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
    archive = zipfile.ZipFile(io.BytesIO(res.content))
    assert {"orders.csv", "users.csv", "customers.csv"} <= set(archive.namelist())
    rows = list(csv.DictReader(io.StringIO(archive.read("users.csv").decode("utf-8-sig"))))
    assert {r["username"] for r in rows} == {"alpha_adm", "alpha_drv"} and "hashed_password" not in rows[0]
    assert "hash-secret" not in b"".join(archive.read(n) for n in archive.namelist()).decode("utf-8", "ignore")
    assert all(r["organization_id"] == str(env.a.org.id) for r in csv.DictReader(io.StringIO(archive.read("orders.csv").decode("utf-8-sig"))))
    assert env.client.get(f"/platform/organizations/{env.b.org.id}/exports/{export_id}/download", headers=_auth(env.root)).status_code == 404
    [download] = env.db.query(AuditLog).filter(AuditLog.action == "platform.org_export_download").all()
    assert download.organization_id == env.a.org.id and download.actor_id == env.root.id
    assert download.reason == "پیگیری پرونده آزمایشی" and download.details["grant_id"] == grant_id
    assert env.client.post(f"/platform/support-access/{grant_id}/revoke", headers=_auth(env.root)).status_code == 200
    assert env.client.get(url, headers=_auth(env.root)).status_code == 403


def test_preexisting_zip_requires_a_current_contact_grant(contacts):
    env = contacts
    marker = env.a.admin.mobile
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("users.csv", f"id,mobile\n{env.a.admin.id},{marker}\n")
    path = storage.save(f"exports/{env.a.org.id}/legacy-export.zip", archive.getvalue())
    row = TenantExport(organization_id=env.a.org.id, status="done", path=path, finished_at=_now() - timedelta(days=1))
    env.db.add(row)
    env.db.commit()
    url = f"/platform/organizations/{env.a.org.id}/exports/{row.id}/download"
    headers = _auth(env.root)
    _grant(env, scope="operations")
    denied = env.client.get(url, headers=headers)
    assert denied.status_code == 403 and denied.headers["cache-control"] == "no-store"
    assert marker not in denied.text
    _grant(env)
    result = env.client.get(url, headers=headers)
    assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
    assert result.content == archive.getvalue()


def _deprovision(env, slug="alpha"):
    return env.client.post(f"/platform/organizations/{env.a.org.id}/deprovision", headers=_auth(env.root), json={"reason": "پایان قرارداد", "confirm_slug": slug})


def test_deprovision_needs_recent_export_and_typed_slug_and_can_be_canceled(env, monkeypatch):
    from app import tasks
    monkeypatch.setattr(tasks.export_tenant_task, "delay", lambda *a: None)
    assert _deprovision(env).status_code == 400
    _export(env)
    assert _deprovision(env, "beta").status_code == 400
    res = _deprovision(env)
    assert res.status_code == 200 and res.json()["erase_after"]
    assert env.client.get("/orders/", headers=_auth(env.a.admin)).status_code == 403
    db = env.Session()
    set_tenant(db, None)
    assert platform_service.erase_due(db) == 0                                   # مهلت هنوز نگذشته
    db.close()
    assert env.client.post(f"/platform/organizations/{env.a.org.id}/deprovision/cancel", headers=_auth(env.root), json={"reason": "مشتری برگشت"}).status_code == 200
    assert env.client.get("/orders/", headers=_auth(env.a.admin)).status_code == 200


def test_erase_removes_personal_data_and_files_but_keeps_ledger_and_other_tenants(env, monkeypatch):
    from app import tasks
    monkeypatch.setattr(tasks.export_tenant_task, "delay", lambda *a: None)
    mine = _order(env).json()
    theirs = _order(env, env.b).json()
    storage.save(f"deliveries/{env.a.org.id}/{mine['id']}/1.png", b"x")
    storage.save(f"deliveries/{env.b.org.id}/{theirs['id']}/1.png", b"y")
    _export(env)
    assert _deprovision(env).status_code == 200
    db = env.Session()
    set_tenant(db, None)
    movements_before = db.query(StockMovement).execution_options(skip_tenant_filter=True).count()
    assert platform_service.erase_due(db, _now() + timedelta(days=31)) == 1
    assert platform_service.erase_due(db, _now() + timedelta(days=31)) == 0      # دوباره اجرا نمی‌شود
    db.expire_all()
    order = db.query(Order).filter(Order.id == mine["id"]).execution_options(skip_tenant_filter=True).one()
    assert order.recipient_name is None and order.recipient_mobile is None and order.destination_address is None
    assert order.tracking_code == mine["tracking_code"]
    customer = db.query(Customer).filter(Customer.organization_id == env.a.org.id).execution_options(skip_tenant_filter=True).one()
    assert customer.name == "حذف‌شده" and "0912" not in customer.mobile
    admin = db.query(User).filter(User.id == env.a.admin.id).execution_options(skip_tenant_filter=True).one()
    assert admin.username.startswith("deleted-") and admin.email is None and admin.hashed_password == "!" and admin.is_active is False
    assert db.query(StockMovement).execution_options(skip_tenant_filter=True).count() == movements_before
    other = db.query(Order).filter(Order.id == theirs["id"]).execution_options(skip_tenant_filter=True).one()
    assert other.recipient_name == "مریم احمدی"
    assert not (env.media / "deliveries" / str(env.a.org.id)).exists() and (env.media / "deliveries" / str(env.b.org.id)).exists()
    assert db.query(TenantExport).filter(TenantExport.organization_id == env.a.org.id).count() == 1
    db.close()
    assert env.client.get("/orders/", headers=_auth(env.b.admin)).status_code == 200


def test_platform_health_reports_queue_state(env):
    response = env.client.get("/platform/operations", headers=_auth(env.support))
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    body = response.json()
    assert {"pending", "oldest_pending_seconds", "queue_depth", "messages", "tasks"} <= set(body)
    assert {c["key"] for c in body["monitoring"]["checks"]} == {"queue", "backup", "uploads"}
    assert env.client.get("/platform/operations").status_code == 401
    assert env.client.get("/platform/operations", headers=_auth(env.a.admin)).status_code == 403
    assert env.client.post(f"/platform/organizations/{env.a.org.id}/suspend", headers=_auth(env.a.admin), json={"reason": "تلاش", "confirm_slug": "alpha"}).status_code == 403
