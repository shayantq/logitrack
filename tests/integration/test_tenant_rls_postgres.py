"""Exercise the migration with the runtime role and real PostgreSQL policies."""
import secrets
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from threading import Barrier, Event
from time import monotonic, sleep
from types import SimpleNamespace

import pytest
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session, sessionmaker

from app import db_roles
from app.core import totp
from app.core.rate_limit import login_failure_limiter
from app.core.security import bcrypt_context
from app.core.tenancy import TenantIsolationError, lookup_scope, set_system_scope, set_tenant
from app.database import Base, get_db
from app.main import app
from app.models import (
    AuditLog, DomainEvent, EpcisReceipt, Inventory, Order, OrderItem, Organization, OutboundMessage, PasswordReset,
    Product, RoleEnum, StockDocument, Stocktake, User, Warehouse,
)
from app.models_productivity import DeliveryAttempt, SupportAccessGrant
from app.schemas.organization import OrganizationRequestCreate
from app.services import (
    delivery_service, messaging, notification_service, order_service, organization_request_service, session_service,
    stock_ledger, stocktake_service, user_service,
)
from app.services.exceptions import ConflictError, ForbiddenError, NotFoundError
from tests.integration.conftest import TEST_DATABASE_URL

PASSWORD = "rls-sample-password"
REQUEST_IP = "127.0.0.5"


@dataclass(frozen=True)
class Tenant:
    id: int
    username: str
    product_id: int
    order_id: int
    tracking_code: str
    stock: int


def _make_tenant(db: Session, slug: str, stock: int, password_hash: str) -> Tenant:
    org = Organization(name=slug, slug=slug)
    db.add(org)
    db.flush()
    set_tenant(db, org.id)
    user = User(username=slug, email=f"{slug}@example.com", role=RoleEnum.ORG_ADMIN, hashed_password=password_hash)
    product = Product(name=slug, sku="RLS-SAME-SKU", price=100, weight_kg=1)
    warehouse = Warehouse(name="RLS Warehouse", location="تهران")
    db.add_all([user, product, warehouse])
    db.flush()
    db.add(Inventory(product_id=product.id, warehouse_id=warehouse.id, quantity=stock))
    day = datetime.now(timezone.utc).replace(tzinfo=None)
    order = Order(tracking_code=f"LT-{secrets.token_hex(4).upper()}", destination_city="تهران", size="m", status="pending", priority=False,
                  delivery_window_start=day, delivery_window_end=day + timedelta(days=1), warehouse_id=warehouse.id)
    db.add(order)
    db.flush()
    return Tenant(org.id, user.username, product.id, order.id, order.tracking_code, stock)


@pytest.fixture(scope="module")
def rls_db():
    if not TEST_DATABASE_URL or make_url(TEST_DATABASE_URL).get_backend_name() != "postgresql":
        pytest.skip("A separate PostgreSQL test database is required")
    scripts = ScriptDirectory.from_config(Config("alembic.ini"))
    revision = scripts.get_revision("0047_tenant_rls").module
    receipt_revision = scripts.get_revision("0054_epcis_receipts").module
    admin = create_engine(TEST_DATABASE_URL)
    suffix = secrets.token_hex(4)
    role = f"pasineh_rls_test_{suffix}"
    password = secrets.token_urlsafe(24)
    engine = create_engine(make_url(TEST_DATABASE_URL).set(username=role, password=password), pool_size=1, max_overflow=1)
    with Session(admin) as db:
        password_hash = bcrypt_context.hash(PASSWORD)
        a = _make_tenant(db, f"rls-a-{suffix}", 17, password_hash)
        b = _make_tenant(db, f"rls-b-{suffix}", 29, password_hash)
        db.commit()
    with admin.begin() as connection, Operations.context(MigrationContext.configure(connection)):
        revision.upgrade()
        receipt_revision.enable_receipt_rls()
    db_roles.ensure_role(TEST_DATABASE_URL, role, password)
    db_roles.grant(TEST_DATABASE_URL, role)
    try:
        yield sessionmaker(engine), a, b
    finally:
        engine.dispose()
        with admin.begin() as connection, Operations.context(MigrationContext.configure(connection)):
            connection.exec_driver_sql("DROP POLICY tenant_scope ON epcis_receipts")
            connection.exec_driver_sql("ALTER TABLE epcis_receipts DISABLE ROW LEVEL SECURITY")
            revision.downgrade()
            connection.execute(text("SELECT set_config('pasineh.ledger_maintenance', 'on', true)"))
            connection.execute(text("""
                DELETE FROM outbound_messages WHERE password_reset_id IN (
                    SELECT password_resets.id FROM password_resets JOIN users ON users.id = user_id
                    WHERE users.organization_id IN (:a, :b)
                ) OR dedupe_key IN (
                    SELECT 'request:' || tracking_code || ':received:email' FROM organization_requests WHERE requester_ip = :ip
                )
            """), {"a": a.id, "b": b.id, "ip": REQUEST_IP})
            connection.execute(text("DELETE FROM organization_requests WHERE requester_ip = :ip"), {"ip": REQUEST_IP})
            connection.execute(text("""
                DELETE FROM audit_logs WHERE actor_id IN (SELECT id FROM users WHERE username = :username)
                    OR (target_type = 'user' AND target_id IN (SELECT id FROM users WHERE username = :username))
            """), {"username": f"{a.username}-platform"})
            connection.execute(text("DELETE FROM users WHERE username = :username"), {"username": f"{a.username}-platform"})
            connection.execute(text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": a.id, "b": b.id})
            connection.exec_driver_sql(f'DROP OWNED BY "{role}"')
            connection.exec_driver_sql(f'DROP ROLE "{role}"')
        admin.dispose()


def test_policies_cover_tenant_and_principal_tables(rls_db):
    sessions, _, _ = rls_db
    with sessions() as db:
        covered = set(db.scalars(text("""
            SELECT relname FROM pg_class JOIN pg_namespace ON pg_namespace.oid = relnamespace
            WHERE nspname = 'public' AND relrowsecurity
        """)))
    expected = {table.name for table in Base.metadata.tables.values() if "organization_id" in table.c}
    assert covered == expected | {"organizations", "auth_sessions", "password_resets"}


def test_order_and_delivery_scope_with_postgres_runtime_role(rls_db):
    sessions, a, b = rls_db
    with sessions() as db:
        set_tenant(db, a.id)
        own = db.get(Order, a.order_id)
        org_admin = db.query(User).filter(User.username == a.username).one()
        another_warehouse = Warehouse(name="Scope Fixture Warehouse")
        db.add(another_warehouse)
        db.flush()
        manager = User(username=f"{a.username}-manager", email=f"{a.username}-manager@example.com",
                       role=RoleEnum.WAREHOUSE_MANAGER, hashed_password="fixture", warehouse_id=own.warehouse_id)
        other = Order(tracking_code=f"LT-{secrets.token_hex(4).upper()}", warehouse_id=another_warehouse.id,
                      destination_city="Tehran", size="m", status="pending", priority=False,
                      delivery_window_start=own.delivery_window_start, delivery_window_end=own.delivery_window_end)
        legacy = Order(tracking_code=f"LT-{secrets.token_hex(4).upper()}", destination_city="Tehran",
                       size="m", status="pending", priority=False, delivery_window_start=own.delivery_window_start,
                       delivery_window_end=own.delivery_window_end)
        db.add_all([manager, other, legacy])
        db.flush()
        for order in (own, other, legacy):
            db.add(DeliveryAttempt(order_id=order.id, attempt_no=1, outcome="failed"))
            notification_service.order_event(db, order, "failed", None, None)
        db.flush()
        assert [o.id for o in order_service.list_orders(db, manager)] == [own.id]
        assert delivery_service.attempts(db, manager, own.id)[0]["outcome"] == "failed"
        for order_id in (other.id, legacy.id, b.order_id):
            with pytest.raises(NotFoundError):
                delivery_service.attempts(db, manager, order_id)
        assert delivery_service.attempts(db, org_admin, legacy.id)[0]["outcome"] == "failed"
        assert notification_service.list_for(db, manager)["unread_count"] == 1
        assert notification_service.list_for(db, org_admin)["unread_count"] == 3
        db.rollback()


def test_epcis_receipt_policy_scopes_reads_and_requires_an_epcis_event(rls_db):
    sessions, a, b = rls_db
    with sessions() as db:
        set_tenant(db, a.id)
        event = DomainEvent(event_type="epcis.packing", aggregate_type="package", aggregate_id=1, payload={})
        other_event = DomainEvent(event_type="order.packed", aggregate_type="order", aggregate_id=a.order_id, payload={})
        db.add_all([event, other_event])
        db.flush()
        received_at = datetime.now(timezone.utc).replace(tzinfo=None)
        db.add(EpcisReceipt(event_id=event.id, capture_id="rls-epcis-test", received_at=received_at))
        db.flush()
        assert db.scalars(text("SELECT event_id FROM epcis_receipts")).all() == [event.id]

        set_tenant(db, b.id)
        assert not db.scalars(text("SELECT event_id FROM epcis_receipts")).all()
        set_tenant(db, a.id)
        db.add(EpcisReceipt(event_id=other_event.id, capture_id="rls-epcis-test", received_at=received_at))
        with pytest.raises(DBAPIError) as failure:
            db.flush()
        assert failure.value.orig.sqlstate == "42501"


def test_scope_filters_direct_queries_and_clears_on_pool_reuse(rls_db):
    sessions, a, b = rls_db
    with sessions() as db:
        assert not db.scalars(text("SELECT id FROM orders")).all()
        pid = db.scalar(text("SELECT pg_backend_pid()"))
        set_tenant(db, a.id)
        assert db.scalars(text("SELECT id FROM orders")).all() == [a.order_id]
        assert db.scalars(text("SELECT quantity FROM inventories")).all() == [a.stock]
        db.commit()
        assert db.scalars(text("SELECT id FROM products")).all() == [a.product_id]
    with sessions() as db:
        assert db.scalar(text("SELECT pg_backend_pid()")) == pid
        assert not db.scalars(text("SELECT id FROM orders")).all()
        set_tenant(db, b.id)
        assert db.scalars(text("SELECT id FROM orders")).all() == [b.order_id]
        assert db.scalars(text("SELECT quantity FROM inventories")).all() == [b.stock]
        db.rollback()
        assert db.scalars(text("SELECT id FROM products")).all() == [b.product_id]


def test_scope_rejects_writes_to_another_tenant(rls_db):
    sessions, a, b = rls_db
    with sessions() as db:
        set_tenant(db, a.id)
        changed = db.execute(text("UPDATE orders SET notes = 'RLS test' WHERE id = :id"), {"id": b.order_id})
        assert changed.rowcount == 0
        with pytest.raises(DBAPIError) as failure:
            db.execute(text("UPDATE products SET organization_id = :org WHERE id = :id"), {"org": b.id, "id": a.product_id})
        assert failure.value.orig.sqlstate == "42501"
        db.rollback()
        assert db.execute(text("UPDATE orders SET notes = 'RLS test' WHERE id = :id"), {"id": a.order_id}).rowcount == 1


def test_public_lookup_is_exact_read_only_and_temporary(rls_db):
    sessions, a, _ = rls_db
    with sessions() as db:
        with lookup_scope(db, "order_tracking", a.tracking_code):
            assert db.scalars(text("SELECT id FROM orders")).all() == [a.order_id]
            assert db.execute(text("UPDATE orders SET notes = 'RLS test' WHERE id = :id"), {"id": a.order_id}).rowcount == 0
        assert not db.scalars(text("SELECT id FROM orders")).all()


def test_cross_tenant_reference_guard_when_target_is_hidden(rls_db):
    sessions, a, b = rls_db
    with sessions() as db:
        set_tenant(db, a.id)
        db.add(OrderItem(order_id=a.order_id, product_id=b.product_id, product_name="RLS test", quantity=1))
        with pytest.raises(TenantIsolationError):
            db.flush()


def test_login_refresh_and_logout_across_transactions(rls_db):
    sessions, a, b = rls_db
    with sessions() as db:
        user, version = user_service.authenticate(db, a.username, PASSWORD)
        issued = session_service.start(db, user, False, version)
        assert db.scalars(text("SELECT username FROM users")).all() == [a.username]
        assert user_service.identity_exists(db, b.username, None)
        assert db.scalars(text("SELECT username FROM users")).all() == [a.username]
    with sessions() as db:
        rotated = session_service.refresh(db, issued.token)
        assert rotated.user.username == a.username
        assert rotated.token and rotated.token != issued.token
    with sessions() as db:
        session_service.end(db, rotated.token)
    with sessions() as db, pytest.raises(session_service.SessionInvalid):
        session_service.refresh(db, rotated.token)


def test_logout_waits_for_a_concurrent_rotation(rls_db, monkeypatch):
    sessions, a, _ = rls_db
    with sessions() as db:
        user, version = user_service.authenticate(db, a.username, PASSWORD)
        issued = session_service.start(db, user, False, version)

    rotating, logout_started, finish_rotation = Event(), Event(), Event()
    new_row, lock_family = session_service._new_row, session_service._lock_family

    def pause_rotation(*args):
        rotating.set()
        assert finish_rotation.wait(10)
        return new_row(*args)

    def signal_logout(db, family):
        if db.info.get("test_logout"):
            logout_started.set()
        return lock_family(db, family)

    def rotate():
        with sessions() as db:
            return session_service.refresh(db, issued.token).token

    def logout():
        with sessions() as db:
            db.info["test_logout"] = True
            session_service.end(db, issued.token)

    monkeypatch.setattr(session_service, "_new_row", pause_rotation)
    monkeypatch.setattr(session_service, "_lock_family", signal_logout)
    with ThreadPoolExecutor(max_workers=2) as pool:
        renewal = pool.submit(rotate)
        try:
            assert rotating.wait(5)
            closure = pool.submit(logout)
            assert logout_started.wait(5)
        finally:
            finish_rotation.set()
        successor = renewal.result(timeout=10)
        closure.result(timeout=10)
    assert successor
    with sessions() as db, pytest.raises(session_service.SessionInvalid):
        session_service.refresh(db, successor)


def test_public_flows_can_enqueue_only_their_own_messages(rls_db, monkeypatch):
    sessions, a, _ = rls_db
    monkeypatch.setattr(messaging, "sms_enabled", lambda: False)
    monkeypatch.setattr(messaging, "email_enabled", lambda: True)
    with sessions() as db:
        user_service.request_password_reset(db, a.username)
        assert db.scalar(text("SELECT count(*) FROM password_resets")) == 1
        assert db.scalar(text("SELECT count(*) FROM outbound_messages")) == 1

    request = OrganizationRequestCreate(
        name="آزمایش RLS", legal_name="شرکت آزمایش RLS", business_type="retail", national_id="10101234567",
        province="قزوین", city="قزوین", address="قزوین، خیابان نمونه، پلاک ۱۲", employee_count="11-50",
        monthly_order_volume="100-1000", requested_features=["transport"], contact_name="کاربر نمونه",
        contact_mobile="09121234567", contact_email="rls-qa@example.com",
    )
    with sessions() as db:
        created = organization_request_service.submit_request(db, request, REQUEST_IP)
        assert db.scalar(text("SELECT count(*) FROM organization_requests")) == 0
        assert db.scalar(text("SELECT count(*) FROM outbound_messages")) == 0
        code = created.tracking_code
        assert organization_request_service.get_public_status(db, code).status == "pending"
        with lookup_scope(db, "organization_request", code):
            assert db.scalar(text("SELECT count(*) FROM outbound_messages")) == 1


def test_concurrent_password_recovery_keeps_one_valid_code_and_one_completion(rls_db, monkeypatch):
    sessions, _, b = rls_db
    monkeypatch.setattr(messaging, "sms_enabled", lambda: False)
    monkeypatch.setattr(messaging, "email_enabled", lambda: True)
    request_count = user_service.RESET_MAX_PER_HOUR + 1
    request_start = Barrier(request_count, timeout=5)

    def request_code():
        request_start.wait()
        with sessions() as db:
            user_service.request_password_reset(db, b.username)

    with ThreadPoolExecutor(max_workers=request_count) as pool:
        requests = [pool.submit(request_code) for _ in range(request_count)]
        for result in requests:
            result.result(timeout=15)

    with sessions() as db:
        set_system_scope(db)
        user_id = db.query(User).filter_by(username=b.username).one().id
        issued = db.query(PasswordReset).filter_by(user_id=user_id)
        assert issued.count() == user_service.RESET_MAX_PER_HOUR
        active = issued.filter_by(used_at=None).one()
        message = db.query(OutboundMessage).filter_by(password_reset_id=active.id, channel="email").one()
        code = message.body.splitlines()[0].rsplit(" ", 1)[-1]
        assert len(code) == 6 and code.isascii() and code.isdecimal()

    confirm_start = Barrier(2, timeout=5)

    def confirm_code():
        confirm_start.wait()
        with sessions() as db:
            try:
                user_service.confirm_password_reset(db, b.username, code, "rls-recovered-password")
            except ConflictError:
                return False
            return True

    with ThreadPoolExecutor(max_workers=2) as pool:
        confirmations = [pool.submit(confirm_code) for _ in range(2)]
        assert sum(result.result(timeout=15) for result in confirmations) == 1

    with sessions() as db:
        set_system_scope(db)
        assert db.query(PasswordReset).filter_by(user_id=user_id, used_at=None).count() == 0
        completed = db.query(AuditLog).filter_by(action="auth.password_reset", target_id=user_id).one()
        assert completed.organization_id == b.id and completed.details is None


def test_platform_scope_follows_verified_mfa(rls_db, monkeypatch):
    sessions, a, b = rls_db
    username = f"{a.username}-platform"
    with sessions() as db:
        set_system_scope(db)
        db.add(User(username=username, role=RoleEnum.PLATFORM_ADMIN, hashed_password=bcrypt_context.hash(PASSWORD)))
        db.commit()

    def get_rls_db():
        with sessions() as db:
            yield db

    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("TOTP_ENCRYPTION_KEY", "ab" * 32)
    monkeypatch.setitem(app.dependency_overrides, get_db, get_rls_db)
    clock = 1_800_000_000
    monkeypatch.setattr(totp, "time", SimpleNamespace(time=lambda: clock))
    monkeypatch.setattr(totp, "new_secret", lambda: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ")
    login_failure_limiter.reset()
    with TestClient(app) as client:
        credentials = {"username": username, "password": PASSWORD}
        before = client.post("/auth/token", data=credentials)
        assert before.status_code == 200
        headers = {"Authorization": f"Bearer {before.json()['access_token']}"}
        assert client.get("/platform/organizations", headers=headers).status_code == 403
        setup = client.post("/auth/mfa/setup", headers=headers)
        assert setup.status_code == 200
        secret = setup.json()["secret"]
        enabled = client.post("/auth/mfa/enable", headers=headers, json={"code": totp.code_at(secret)})
        assert enabled.status_code == 204
        after = client.post("/auth/token", data={**credentials, "otp": totp.code_at(secret, clock + totp.STEP)})
        assert after.status_code == 200
        headers = {"Authorization": f"Bearer {after.json()['access_token']}"}
        organizations = client.get("/platform/organizations", headers=headers)
        assert organizations.status_code == 200
        assert {a.id, b.id}.issubset({org["id"] for org in organizations.json()})

        base = f"/platform/organizations/{a.id}"
        contact_url = f"{base}/support-contacts"
        assert client.get(contact_url, headers=headers).status_code == 403
        me = client.get("/users/me", headers=headers).json()
        grant_body = {
            "user_id": me["id"], "reason": "Synthetic contact review", "scope": "contacts",
        }
        grant = client.post(f"{base}/support-access", headers=headers, json=grant_body)
        assert grant.status_code == 200 and grant.json()["scope"] == "contacts"
        contacts = client.get(contact_url, headers=headers)
        assert contacts.status_code == 200
        assert {user["email"] for user in contacts.json()["users"]} == {f"{a.username}@example.com"}
        assert client.get(f"/platform/organizations/{b.id}/support-contacts", headers=headers).status_code == 403
        assert client.get(f"{base}/support-view", headers=headers).status_code == 403
        grant_id = grant.json()["id"]
        assert contacts.json()["grant_id"] == grant_id
        assert client.head(f"{contact_url}/{grant_id}", headers=headers).status_code == 204
        assert client.post(f"/platform/support-access/{grant_id}/revoke", headers=headers).status_code == 200
        assert client.get(contact_url, headers=headers).status_code == 403
        assert client.head(f"{contact_url}/{grant_id}", headers=headers).status_code == 403
        racing_grant = client.post(f"{base}/support-access", headers=headers, json=grant_body)
        assert racing_grant.status_code == 200
        _assert_contact_read_observes_concurrent_revocation(
            sessions, client, headers, contact_url, racing_grant.json()["id"], me["id"],
        )
    with sessions() as db:
        set_tenant(db, a.id)
        [audit] = db.query(AuditLog).filter(AuditLog.action == "platform.support_contacts_view").all()
        assert audit.actor_id == me["id"] and audit.reason == "Synthetic contact review"


def _assert_contact_read_observes_concurrent_revocation(sessions, client, headers, contact_url, grant_id, user_id):
    read_started = Event()
    reader_pid = None

    def observe_lock_query(conn, cursor, statement, params, context, executemany):
        nonlocal reader_pid
        if "FOR UPDATE OF support_access_grants" in statement:
            reader_pid = conn.connection.driver_connection.info.backend_pid
            read_started.set()

    with ThreadPoolExecutor(max_workers=1) as pool, sessions() as revoker:
        set_system_scope(revoker)
        engine = revoker.get_bind()
        holder_pid = revoker.scalar(text("SELECT pg_backend_pid()"))
        row = revoker.query(SupportAccessGrant).filter_by(id=grant_id).with_for_update().one()
        row.revoked_at = datetime.now(timezone.utc).replace(tzinfo=None)
        row.revoked_by_id = user_id
        revoker.flush()
        event.listen(engine, "before_cursor_execute", observe_lock_query)
        try:
            read = pool.submit(client.get, contact_url, headers=headers)
            assert read_started.wait(5), "contact read did not issue the grant lock query"
            deadline = monotonic() + 5
            while holder_pid not in revoker.scalar(text("SELECT pg_blocking_pids(:pid)"), {"pid": reader_pid}):
                assert monotonic() < deadline, "contact read did not wait for concurrent revocation"
                sleep(0.01)
        finally:
            revoker.commit()
            event.remove(engine, "before_cursor_execute", observe_lock_query)
        assert read.result(timeout=5).status_code == 403


@pytest.mark.parametrize("concurrent_action", ["same_checker", "other_checker", "recount"])
def test_sensitive_stocktake_has_one_posting_under_concurrent_review(rls_db, concurrent_action):
    sessions, a, b = rls_db
    with sessions() as db:
        set_tenant(db, a.id)
        maker = db.query(User).filter_by(username=a.username).one()
        warehouse = Warehouse(name=f"Scope fixture {concurrent_action}", location="Tehran")
        product = Product(name="Stocktake fixture", sku=f"scope-check-{concurrent_action}", price=1_000_000, weight_kg=1)
        reviewer = User(username=f"{a.username}-{concurrent_action}", email=f"checker-{concurrent_action}@example.com",
                        role=RoleEnum.ORG_ADMIN, hashed_password="fixture")
        alternate = User(username=f"{a.username}-other-{concurrent_action}", email=f"alternate-{concurrent_action}@example.com",
                         role=RoleEnum.ORG_ADMIN, hashed_password="fixture")
        db.add_all([product, reviewer, alternate, warehouse])
        db.flush()
        warehouse_id = warehouse.id
        bucket = stock_ledger.lock_bucket(db, product.id, warehouse_id)
        stock_ledger.record(db, bucket, 20, "receipt")
        db.commit()
        reviewer_id, alternate_id, bucket_id = reviewer.id, alternate.id, bucket.id
        stocktake = stocktake_service.create(db, maker, warehouse_id=warehouse_id, scope="partial",
                                             product_ids=[product.id], title=None, note=None)
        stocktake_id, line_id = stocktake["id"], stocktake["lines"][0]["id"]
        stocktake_service.count(db, maker, stocktake_id, line_id, 10)
        assert stocktake_service.submit(db, maker, stocktake_id)["needs_full_approval"]
        with pytest.raises(ForbiddenError):
            stocktake_service.approve(db, maker, stocktake_id, {})
        assert db.get(Stocktake, stocktake_id).status == "review"
        assert db.get(Inventory, bucket_id).quantity == 20

    with sessions() as db:
        set_tenant(db, b.id)
        foreign = db.query(User).filter_by(username=b.username).one()
        with pytest.raises(NotFoundError):
            stocktake_service.approve(db, foreign, stocktake_id, {})

    second_started = Event()
    second_pid = None

    def run_second():
        with sessions() as db:
            set_tenant(db, a.id)
            # Reuse an identity-map entry after the first transaction posts.
            active = db.get(Stocktake, stocktake_id)
            assert active.status == "review"
            actor = db.get(User, reviewer_id if concurrent_action == "same_checker" else alternate_id)
            if concurrent_action == "recount":
                return stocktake_service.recount(db, actor, stocktake_id, [line_id], None)
            return stocktake_service.approve(db, actor, stocktake_id, {})

    try:
        with ThreadPoolExecutor(max_workers=1) as pool, sessions() as holder:
            set_tenant(holder, a.id)
            reviewer = holder.get(User, reviewer_id)
            holder_pid = holder.scalar(text("SELECT pg_backend_pid()"))
            holder.query(Stocktake).filter_by(id=stocktake_id).with_for_update(of=Stocktake).one()
            engine = holder.get_bind()

            def observe_lock(conn, cursor, statement, params, context, executemany):
                nonlocal second_pid
                pid = conn.connection.driver_connection.info.backend_pid
                if pid != holder_pid and "FOR UPDATE OF stocktakes" in statement:
                    second_pid = pid
                    second_started.set()

            event.listen(engine, "before_cursor_execute", observe_lock)
            try:
                concurrent = pool.submit(run_second)
                assert second_started.wait(5), "the concurrent reviewer did not request the stocktake lock"
                deadline = monotonic() + 5
                while holder_pid not in holder.scalar(text("SELECT pg_blocking_pids(:pid)"), {"pid": second_pid}):
                    assert monotonic() < deadline, "the concurrent reviewer did not wait for the posting transaction"
                    sleep(0.01)
                approved = stocktake_service.approve(holder, reviewer, stocktake_id, {line_id: "loss"}, "Fixture reviewer")
                if concurrent_action == "same_checker":
                    assert concurrent.result(timeout=5) == approved
                else:
                    with pytest.raises(ConflictError):
                        concurrent.result(timeout=5)
            finally:
                holder.rollback()
                event.remove(engine, "before_cursor_execute", observe_lock)

        with sessions() as db:
            set_tenant(db, a.id)
            assert db.get(Inventory, bucket_id).quantity == 10
            doc = db.query(StockDocument).filter_by(reference_type="stocktake", reference_id=stocktake_id).one()
            assert doc.posted_by_id == reviewer_id and [movement.quantity_change for movement in doc.movements] == [-10]
            assert db.query(AuditLog).filter_by(action="stocktake.approve", target_type="stocktake", target_id=stocktake_id).count() == 1
            assert db.query(DomainEvent).filter_by(event_type="stock.document.posted", aggregate_id=doc.id).count() == 1
    finally:
        with sessions() as db:
            set_tenant(db, a.id)
            db.delete(db.get(Stocktake, stocktake_id))
            db.commit()
