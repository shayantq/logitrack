"""
عملیات پلتفرم (docs/operations-guide.md، مرحله ۴): تعلیق مرحله‌ای، پلن و سقف‌ها، دسترسی موقت پشتیبانی، پرچم قابلیت،
خروجی داده سازمان و چرخه خروج سازمان.

اصل‌ها:
  • تعلیق کار تازه را می‌بندد ولی کار در جریان (سفرها و برگشت‌ها) تا آخر می‌رود.
  • سقف پلن فقط جلوی کار تازه را می‌گیرد و هیچ عملیات بازی را نمی‌شکند؛ کاهش پلن مهلت دارد.
  • عملیات حساس شناسه سازمان را به‌صورت تایپی می‌خواهد و با دلیل در گزارش فعالیت می‌ماند.
  • خروج سازمان حذف فیزیکی نیست: اسناد انبار و گزارش فعالیت عمداً غیرقابل‌حذف‌اند، پس داده شخصی و فایل‌ها پاک می‌شوند
    و سوابق انبار می‌ماند.
"""
import csv
import io
import re
import logging
import shutil
import uuid
import zipfile
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import select, text, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.core import storage
from app.database import Base
from app.models import AuditLog, AuthSession, Customer, Order, Organization, Ticket, TicketMessage, User, Warehouse
from app.models_productivity import DeliveryEvidence, DeliveryEvidenceEvent, DeliveryEvidenceNote, FeatureFlag, OutboundMessage, PlanChange, SupportAccessGrant, TenantExport
from app.schemas.platform_ops import SupportScope
from app.services import audit_service
from app.services.exceptions import ConflictError, DomainError, ForbiddenError, NotFoundError

# همان سقف‌های frontend/src/pages/public/content/pricing.ts
PLANS = {
    "trial": {"label": "آزمایشی", "warehouses": 1, "drivers": 3, "orders": 100, "users": 2, "modules": ["reorder", "stocktake", "branding", "phone"]},
    "basic": {"label": "پایه", "warehouses": 1, "drivers": 5, "orders": 500, "users": 3, "modules": []},
    "pro": {"label": "حرفه‌ای", "warehouses": 3, "drivers": 25, "orders": 3000, "users": 10, "modules": ["reorder", "stocktake", "branding", "phone"]},
    "enterprise": {"label": "سازمانی", "warehouses": 10, "drivers": 100, "orders": 20000, "users": 50, "modules": ["reorder", "stocktake", "branding", "phone"]},
}
RESOURCE_LABELS = {"warehouses": "انبار", "drivers": "راننده", "orders": "سفارش این ماه", "users": "کاربر پنل"}
DOWNGRADE_GRACE = timedelta(days=14)
NEAR_LIMIT = 0.8
SUPPORT_MAX_MINUTES = 240
CONTACT_GRANT_ACTION = "platform.support_contact_grant"
DEPROVISION_GRACE = timedelta(days=30)
EXPORT_VALID = timedelta(days=30)
EXPORT_LEASE_MARGIN = timedelta(seconds=60)
EXPORT_FAILED_MESSAGE = "ساخت این خروجی ناتمام ماند؛ می‌توانید دوباره درخواست دهید."
EXPORT_STALE_MESSAGE = "ساخت این خروجی متوقف شده است و دیگر پیش نمی‌رود."
EXPORT_WAITING_MESSAGE = "این خروجی هنوز شروع نشده است؛ صف کار شلوغ است یا درخواست به پردازش پس‌زمینه نرسیده."
# ستون‌هایی که هرگز از سازمان خارج نمی‌شوند
EXPORT_SECRET_COLUMNS = {"hashed_password", "totp_secret", "totp_last_step", "token_version", "access_token", "rating_token", "request_hash", "idempotency_key"}
# جدول‌های سند و گزارش فعالیت با trigger غیرقابل‌تغییرند و در پاک‌سازی دست نمی‌خورند
logger = logging.getLogger("pasineh")
IMMUTABLE_TABLES = {"stock_movements", "stock_movement_lines", "domain_events", "stock_documents", "audit_logs", "delivery_evidence", "delivery_evidence_events", "purchase_request_events"}
PII_COLUMNS = {
    "recipient_name", "recipient_mobile", "requester_name", "requester_mobile", "destination_address", "destination_postal_code", "first_name", "last_name",
    "national_code", "birth_date", "mobile", "address", "postal_code", "note", "exception_note", "body", "photo_path", "attachment_path", "decision_note", "response_note",
    "resolution", "email",
}
FEATURES = {"customer_requests": "درخواست مشتری از صفحه رهگیری"}
# کار در جریان که در تعلیق هم باید تمام شود (سفرها، برگشت و تعیین تکلیف)
SUSPENDED_ALLOWED = re.compile(
    r"^/(auth/.+|handovers/\d+/respond|notifications(/.*)?|orders/\d+/(status|contacts|mission|resolve-failure|handovers|attempts/\d+/photo|driver-returns/\d+/receive|checkpoints(/.*)?)|exceptions/report|users/me(/.*)?)$")


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _org(db: Session, organization_id: int) -> Organization:
    org = db.get(Organization, organization_id)
    if org is None:
        raise NotFoundError("سازمان مورد نظر یافت نشد.")
    return org


def _confirm(org: Organization, confirm_slug: str | None) -> None:
    if (confirm_slug or "").strip() != org.slug:
        raise ConflictError(f"برای تأیید، شناسه سازمان ({org.slug}) را دقیق بنویسید.")


def _audit(db: Session, user: User, action: str, summary: str, org: Organization, reason: str | None = None,
           *, details: dict | None = None) -> None:
    audit_service.log(db, user, action, summary[:500], target_type="organization", target_id=org.id, target_label=org.name,
                      organization_id=org.id, reason=reason, details=details)


# ---------------------------------------------------------------------------
# تعلیق
# ---------------------------------------------------------------------------
def blocked_by_suspension(org: Organization | None, method: str, path: str) -> bool:
    if org is None or org.suspended_at is None or method in ("GET", "HEAD", "OPTIONS"):
        return False
    return not SUSPENDED_ALLOWED.match(path.rstrip("/"))


def suspend(db: Session, user: User, organization_id: int, reason: str, confirm_slug: str) -> Organization:
    org = _org(db, organization_id)
    _confirm(org, confirm_slug)
    if org.suspended_at is not None:
        raise ConflictError("این سازمان از قبل تعلیق است.")
    org.suspended_at, org.suspension_reason = _now(), reason
    _audit(db, user, "platform.org_suspend", f"سازمان «{org.name}» تعلیق شد", org, reason)
    db.commit()
    return org


def resume(db: Session, user: User, organization_id: int, reason: str) -> Organization:
    org = _org(db, organization_id)
    if org.suspended_at is None:
        raise ConflictError("این سازمان تعلیق نیست.")
    org.suspended_at, org.suspension_reason = None, None
    _audit(db, user, "platform.org_resume", f"تعلیق سازمان «{org.name}» برداشته شد", org, reason)
    db.commit()
    return org


# ---------------------------------------------------------------------------
# پلن و سقف
# ---------------------------------------------------------------------------
def plan_of(org: Organization | None) -> dict:
    return PLANS.get(org.plan_id if org else "enterprise", PLANS["enterprise"])


def modules_of(org: Organization | None) -> list[str]:
    return plan_of(org)["modules"]


def _month_start() -> datetime:
    today = date.today()
    return datetime(today.year, today.month, 1)


def _usage(db: Session, organization_id: int) -> dict[str, int]:
    users = db.query(User.role).filter(User.organization_id == organization_id, User.is_active.is_not(False)).execution_options(skip_tenant_filter=True).all()
    return {
        "warehouses": db.query(Warehouse).filter(Warehouse.organization_id == organization_id, Warehouse.is_active.is_not(False)).execution_options(skip_tenant_filter=True).count(),
        "drivers": sum(1 for (role,) in users if getattr(role, "value", role) == "driver"),
        "users": sum(1 for (role,) in users if getattr(role, "value", role) != "driver"),
        "orders": db.query(Order).filter(Order.organization_id == organization_id, Order.created_at >= _month_start()).execution_options(skip_tenant_filter=True).count(),
    }


def ensure_capacity(db: Session, organization_id: int | None, resource: str) -> None:
    """فقط کار تازه را می‌بندد. در مهلت پس از کاهش پلن چیزی بسته نمی‌شود."""
    if organization_id is None:
        return
    org = db.get(Organization, organization_id)
    if org is None or (org.plan_grace_until is not None and org.plan_grace_until > _now()):
        return
    plan = plan_of(org)
    used = _usage(db, organization_id)[resource]
    if used >= plan[resource]:
        raise ConflictError(f"سقف {RESOURCE_LABELS[resource]} پلن «{plan['label']}» ({plan[resource]}) پر شده است؛ برای ادامه پلن را ارتقا دهید. کارهای در جریان ادامه دارند.")


def plan_summary(db: Session, organization_id: int) -> dict:
    org = _org(db, organization_id)
    plan = plan_of(org)
    used = _usage(db, organization_id)
    return {
        "plan_id": org.plan_id, "label": plan["label"], "version": org.plan_version, "grace_until": org.plan_grace_until, "modules": plan["modules"],
        "resources": [{"key": key, "label": label, "used": used[key], "limit": plan[key], "near_limit": used[key] >= plan[key] * NEAR_LIMIT}
                      for key, label in RESOURCE_LABELS.items()],
    }


def change_plan(db: Session, user: User, organization_id: int, plan_id: str, reason: str) -> dict:
    org = _org(db, organization_id)
    if plan_id not in PLANS:
        raise ConflictError("این پلن معتبر نیست.")
    if plan_id == org.plan_id:
        raise ConflictError("سازمان همین الان روی این پلن است.")
    previous = plan_of(org)
    target = PLANS[plan_id]
    downgrade = any(target[key] < previous[key] for key in RESOURCE_LABELS)
    org.plan_grace_until = _now() + DOWNGRADE_GRACE if downgrade else None
    org.plan_version = (org.plan_version or 1) + 1
    db.add(PlanChange(organization_id=org.id, from_plan=org.plan_id, to_plan=plan_id, version=org.plan_version, limits={k: target[k] for k in RESOURCE_LABELS},
                      modules=target["modules"], reason=reason, changed_by_id=user.id, created_at=_now()))
    org.plan_id = plan_id
    _audit(db, user, "platform.plan_change", f"پلن سازمان «{org.name}» به «{target['label']}» تغییر کرد", org, reason)
    db.commit()
    return plan_summary(db, org.id)


# ---------------------------------------------------------------------------
# دسترسی موقت پشتیبانی
# ---------------------------------------------------------------------------
def _contact_scope_exists():
    # The immutable grant issuance event records the explicit scope without broadening legacy grants.
    return select(AuditLog.id).where(
        AuditLog.action == CONTACT_GRANT_ACTION,
        AuditLog.target_type == "support_access_grant",
        AuditLog.target_id == SupportAccessGrant.id,
        AuditLog.organization_id == SupportAccessGrant.organization_id,
    ).correlate(SupportAccessGrant).exists()


def _grant_out(db: Session, row: SupportAccessGrant, scope: SupportScope) -> dict:
    user = db.get(User, row.user_id)
    return {"id": row.id, "organization_id": row.organization_id, "user_id": row.user_id, "user_name": (user.full_name or user.username) if user else None,
            "scope": scope, "reason": row.reason,
            "expires_at": row.expires_at, "revoked_at": row.revoked_at, "created_at": row.created_at, "active": row.revoked_at is None and row.expires_at > _now()}


def grant_access(db: Session, user: User, organization_id: int, target_user_id: int, reason: str, minutes: int,
                 scope: SupportScope = "operations") -> dict:
    org = _org(db, organization_id)
    target = db.get(User, target_user_id)
    if target is None or target.organization_id is not None or not target.is_active:
        raise ConflictError("دسترسی فقط به کارکنان فعال پلتفرم داده می‌شود.")
    if not 1 <= minutes <= SUPPORT_MAX_MINUTES:
        raise ConflictError(f"مدت دسترسی باید بین ۱ تا {SUPPORT_MAX_MINUTES} دقیقه باشد.")
    now = _now()
    row = SupportAccessGrant(organization_id=org.id, user_id=target.id, reason=reason, granted_by_id=user.id,
                             created_at=now, expires_at=now + timedelta(minutes=minutes))
    db.add(row)
    if scope == "contacts":
        db.flush()
        audit_service.log(db, user, CONTACT_GRANT_ACTION, "اعطای دسترسی موقت به اطلاعات تماس سازمان",
                          target_type="support_access_grant", target_id=row.id, organization_id=org.id,
                          reason=reason, details={"scope": scope, "user_id": target.id})
    else:
        _audit(db, user, "platform.support_grant", f"دسترسی موقت پشتیبانی به سازمان «{org.name}» برای {minutes} دقیقه", org, reason)
    db.commit()
    return _grant_out(db, row, scope)


def revoke_access(db: Session, user: User, grant_id: int) -> dict:
    result = db.query(SupportAccessGrant, _contact_scope_exists()).filter(SupportAccessGrant.id == grant_id) \
        .with_for_update(of=SupportAccessGrant).first()
    if result is None:
        raise NotFoundError("این دسترسی یافت نشد.")
    row, can_view_contacts = result
    if row.revoked_at is not None:
        raise ConflictError("این دسترسی قبلاً لغو شده است.")
    row.revoked_at, row.revoked_by_id = _now(), user.id
    _audit(db, user, "platform.support_revoke", "دسترسی موقت پشتیبانی لغو شد", _org(db, row.organization_id),
           details={"grant_id": row.id})
    db.commit()
    return _grant_out(db, row, "contacts" if can_view_contacts else "operations")


def list_grants(db: Session, organization_id: int) -> list[dict]:
    rows = db.query(SupportAccessGrant, _contact_scope_exists()).filter(SupportAccessGrant.organization_id == organization_id) \
        .order_by(SupportAccessGrant.id.desc()).limit(50).all()
    return [_grant_out(db, row, "contacts" if can_view_contacts else "operations") for row, can_view_contacts in rows]


def _active_support_grant(
    db: Session, user: User, organization_id: int, scope: SupportScope, *, grant_id: int | None = None,
) -> SupportAccessGrant:
    now = _now()
    contact_scope = _contact_scope_exists()
    query = db.query(SupportAccessGrant).filter(
        SupportAccessGrant.organization_id == organization_id, SupportAccessGrant.user_id == user.id,
        SupportAccessGrant.revoked_at.is_(None), SupportAccessGrant.created_at <= now, SupportAccessGrant.expires_at > now,
        contact_scope if scope == "contacts" else ~contact_scope,
    )
    if grant_id is None:
        # Serialize a sensitive read and its audit commit with revocation of that grant.
        query = query.with_for_update(of=SupportAccessGrant)
    else:
        # The status check has no sensitive payload and only validates the grant already used.
        query = query.filter(SupportAccessGrant.id == grant_id)
    grant = query.order_by(SupportAccessGrant.expires_at.desc(), SupportAccessGrant.id.desc()).first()
    if grant is None or grant.expires_at <= _now():
        if scope == "contacts":
            raise ForbiddenError("برای اطلاعات تماس این سازمان، دسترسی موقت با محدودهٔ اطلاعات تماس لازم است.")
        raise ForbiddenError("دسترسی موقت معتبری برای این سازمان ندارید.")
    return grant


def check_contact_grant(db: Session, user: User, organization_id: int, grant_id: int) -> None:
    _active_support_grant(db, user, organization_id, "contacts", grant_id=grant_id)


def _ensure_contact_grant_unexpired(expires_at: datetime) -> None:
    if expires_at <= _now():
        raise ForbiddenError("مهلت دسترسی به اطلاعات تماس این سازمان پایان یافته است.")


def _record_contact_release(
    db: Session, user: User, org: Organization, grant: SupportAccessGrant, action: str, summary: str,
    *, export_id: int | None = None,
) -> None:
    expires_at = grant.expires_at
    _ensure_contact_grant_unexpired(expires_at)
    details = {"grant_id": grant.id, "scope": "contacts"}
    if export_id is not None:
        details["export_id"] = export_id
    try:
        _audit(db, user, action, summary, org, grant.reason, details=details)
        db.commit()
    except SQLAlchemyError as exc:
        db.rollback()
        # SQL errors may include bound values such as the free-text support reason.
        logger.warning("Contact release audit failed (%s): %s", action, type(exc).__name__)
        raise DomainError("ثبت ممیزی در دسترس نیست؛ دوباره تلاش کنید.", status_code=503) from None
    _ensure_contact_grant_unexpired(expires_at)


def support_view(db: Session, user: User, organization_id: int) -> dict:
    """نمای فقط‌خواندنی با دسترسی معتبر. هر مشاهده در گزارش فعالیت همان سازمان می‌ماند و داده تماس مشتری برنمی‌گردد."""
    org = _org(db, organization_id)
    grant = _active_support_grant(db, user, org.id, "operations")
    rows = db.query(Order).filter(Order.organization_id == org.id).execution_options(skip_tenant_filter=True).order_by(Order.id.desc()).limit(100).all()
    _audit(db, user, "platform.support_view", f"مشاهده نمای پشتیبانی سازمان «{org.name}»", org, grant.reason)
    db.commit()
    return {"organization_id": org.id, "expires_at": grant.expires_at, "orders": [
        {"id": o.id, "tracking_code": o.tracking_code, "status": o.status, "stock_state": o.stock_state, "destination_city": o.destination_city, "created_at": o.created_at} for o in rows]}


def support_contacts(db: Session, user: User, organization_id: int) -> dict:
    grant = _active_support_grant(db, user, organization_id, "contacts")
    org = _org(db, organization_id)
    rows = db.query(User.id, User.full_name, User.email, User.mobile) \
        .filter(User.organization_id == org.id).order_by(User.id).all()
    data = {
        "organization_id": org.id,
        "grant_id": grant.id,
        "expires_at": grant.expires_at,
        "organization": {"contact_name": org.contact_name, "phone": org.phone,
                         "contact_mobile": org.contact_mobile, "contact_email": org.contact_email},
        "users": [dict(row._mapping) for row in rows],
    }
    _record_contact_release(db, user, org, grant, "platform.support_contacts_view", "مشاهدهٔ اطلاعات تماس سازمان و کارکنان")
    return data


# ---------------------------------------------------------------------------
# پرچم قابلیت
# ---------------------------------------------------------------------------
def feature_enabled(db: Session, key: str, organization_id: int | None) -> bool:
    """بدون ردیف = روشن. kill همیشه خاموش می‌کند؛ allowlist خالی یعنی برای همه."""
    row = db.query(FeatureFlag).filter(FeatureFlag.key == key).first()
    if row is None:
        return True
    if row.kill_switch or not row.enabled:
        return False
    return not row.allowlist or organization_id in row.allowlist


def _flag_out(key: str, row: FeatureFlag | None) -> dict:
    return {"key": key, "label": FEATURES[key], "enabled": row.enabled if row else True, "kill_switch": row.kill_switch if row else False, "allowlist": (row.allowlist or []) if row else []}


def list_flags(db: Session) -> list[dict]:
    rows = {r.key: r for r in db.query(FeatureFlag).all()}
    return [_flag_out(key, rows.get(key)) for key in FEATURES]


def set_flag(db: Session, user: User, key: str, data) -> dict:
    if key not in FEATURES:
        raise NotFoundError("این قابلیت شناخته نشد.")
    row = db.query(FeatureFlag).filter(FeatureFlag.key == key).first()
    if row is None:
        row = FeatureFlag(key=key)
        db.add(row)
    row.enabled, row.kill_switch, row.allowlist, row.updated_at, row.updated_by_id = data.enabled, data.kill_switch, data.allowlist, _now(), user.id
    audit_service.log(db, user, "platform.feature_flag", f"پرچم {key}: روشن={data.enabled}، توقف اضطراری={data.kill_switch}", target_type="feature_flag", target_label=key, reason=data.reason)
    db.commit()
    return _flag_out(key, row)


# ---------------------------------------------------------------------------
# خروجی داده سازمان
# ---------------------------------------------------------------------------
def _export_lease() -> timedelta:
    """پردازشی که بیش از time_limit وظیفه کار کند کشته شده است؛ حاشیه برای کشتن پردازش و commit پایانی است."""
    from app.tasks import export_tenant_task
    return timedelta(seconds=export_tenant_task.time_limit) + EXPORT_LEASE_MARGIN


def _queue_warning_after() -> timedelta:
    """پیامی که worker برداشته ولی شروع نکرده، پس از visibility_timeout به صف برمی‌گردد؛ پیش از آن نمی‌شود گفت گم شده است."""
    from kombu.transport.redis import Channel
    from app.celery_app import celery_app
    return timedelta(seconds=(celery_app.conf.broker_transport_options or {}).get("visibility_timeout", Channel.visibility_timeout))


def _is_platform_admin(user: User | None) -> bool:
    return user is not None and getattr(user.role, "value", user.role) == "platform_admin"


def _export_out(row: TenantExport, viewer: User | None, retried: bool = False, now: datetime | None = None) -> dict:
    """جزئیات فنی شکست فقط برای ادمین پلتفرم است؛ بقیه پیام امن می‌بینند. این تابع چیزی را تغییر نمی‌دهد."""
    now = now or _now()
    stale = row.status == "pending" and row.lease_until is not None and row.lease_until < now
    waiting = row.status == "pending" and row.started_at is None and row.created_at < now - _queue_warning_after()
    message = EXPORT_FAILED_MESSAGE if row.status == "failed" else EXPORT_STALE_MESSAGE if stale else EXPORT_WAITING_MESSAGE if waiting else None
    admin = _is_platform_admin(viewer)
    return {"id": row.id, "organization_id": row.organization_id, "status": row.status, "created_at": row.created_at, "started_at": row.started_at,
            "finished_at": row.finished_at, "retry_of_id": row.retry_of_id, "retried": retried, "stale": stale, "waiting_too_long": waiting,
            "message": message, "error": row.error if admin else None, "can_retry": admin and not retried and (row.status == "failed" or stale)}


def _enqueue_export(db: Session, row: TenantExport, enqueue) -> None:
    """ردیفی که به صف نرسید همان‌جا ناموفق می‌شود، وگرنه برای همیشه در pending می‌ماند."""
    try:
        enqueue(row.id)
    except Exception as error:
        logger.exception("صف کردن خروجی %s ناموفق بود", row.id)
        row.status, row.error, row.finished_at = "failed", f"EnqueueFailed: {type(error).__name__}"[:200], _now()
        db.commit()
        raise ConflictError("صف کار پس‌زمینه در دسترس نیست و خروجی ناموفق ثبت شد. کمی بعد دوباره تلاش کنید.") from error


def request_export(db: Session, user: User, organization_id: int, reason: str, enqueue) -> dict:
    org = _org(db, organization_id)
    row = TenantExport(organization_id=org.id, status="pending", requested_by_id=user.id, reason=reason, created_at=_now())
    db.add(row)
    _audit(db, user, "platform.org_export", f"خروجی داده سازمان «{org.name}»", org, reason)
    db.commit()
    _enqueue_export(db, row, enqueue)
    return _export_out(row, user)


def retry_export(db: Session, user: User, organization_id: int, export_id: int, reason: str, enqueue) -> dict:
    """تلاش دوباره فقط دستی است و ردیف تازه می‌سازد؛ هر ردیف ناموفق فقط یک بار دوباره ساخته می‌شود (قید یکتای retry_of_id)."""
    org = _org(db, organization_id)
    fail_stale_exports(db, organization_id=org.id, commit=False)
    row = db.query(TenantExport).filter(TenantExport.id == export_id, TenantExport.organization_id == org.id).with_for_update().first()
    if row is None:
        raise NotFoundError("این خروجی یافت نشد.")
    if row.status != "failed":
        raise ConflictError("فقط خروجی ناموفق دوباره ساخته می‌شود.")
    retry = TenantExport(organization_id=org.id, status="pending", requested_by_id=user.id, reason=reason, created_at=_now(), retry_of_id=row.id)
    try:
        with db.begin_nested():
            db.add(retry)
            db.flush()
    except IntegrityError:
        raise ConflictError("این خروجی قبلاً دوباره درخواست شده است.") from None
    _audit(db, user, "platform.org_export_retry", f"ساخت دوباره خروجی شماره {row.id} سازمان «{org.name}»", org, reason)
    db.commit()
    _enqueue_export(db, retry, enqueue)
    return _export_out(retry, user)


def list_exports(db: Session, organization_id: int, viewer: User) -> list[dict]:
    """فقط می‌خواند؛ اجرای متوقف‌شده این‌جا «متوقف» نشان داده می‌شود و ثبت شکست با وظیفه روزانه، تلاش دوباره یا ثبت خروج است."""
    rows = db.query(TenantExport).filter(TenantExport.organization_id == organization_id).order_by(TenantExport.id.desc()).limit(20).all()
    retried = {r for (r,) in db.query(TenantExport.retry_of_id).filter(TenantExport.retry_of_id.in_([r.id for r in rows])).all()} if rows else set()
    now = _now()
    return [_export_out(r, viewer, r.id in retried, now) for r in rows]


def fail_stale_exports(db: Session, now: datetime | None = None, organization_id: int | None = None, commit: bool = True) -> int:
    """اجرایی که lease آن گذشته قطعاً تمام شده است؛ ردیف ناموفق می‌شود. خروجی شروع‌نشده دست نمی‌خورد."""
    now = now or _now()
    query = update(TenantExport).where(TenantExport.status == "pending", TenantExport.lease_until.is_not(None), TenantExport.lease_until < now)
    if organization_id is not None:
        query = query.where(TenantExport.organization_id == organization_id)
    count = db.execute(query.values(status="failed", error="LeaseExpired", finished_at=now).execution_options(synchronize_session=False)).rowcount
    if commit:
        db.commit()
    return count


def _finish_export(db: Session, export_id: int, token: str, **values) -> bool:
    """فقط اجرایی که توکنش هنوز روی ردیف است و ردیف هنوز pending است پایان را ثبت می‌کند."""
    done = db.execute(update(TenantExport).where(TenantExport.id == export_id, TenantExport.run_token == token, TenantExport.status == "pending")
                      .values(finished_at=_now(), **values).execution_options(synchronize_session=False)).rowcount
    db.commit()
    return done == 1


def build_export(db: Session, export_id: int) -> dict:
    """هر جدول سازمانی یک CSV. ستون‌های رمز و توکن هرگز نمی‌آیند. فیلتر سازمان صریح است چون کار با Core انجام می‌شود."""
    row = db.get(TenantExport, export_id)
    if row is None:
        raise NotFoundError("این خروجی یافت نشد.")
    token, now = uuid.uuid4().hex, _now()
    claimed = db.execute(update(TenantExport).where(TenantExport.id == export_id, TenantExport.status == "pending", TenantExport.run_token.is_(None))
                         .values(run_token=token, started_at=now, lease_until=now + _export_lease()).execution_options(synchronize_session=False)).rowcount
    db.commit()
    if not claimed:
        logger.warning("اجرای خروجی %s کنار گذاشته شد؛ ردیف منتظر شروع نبود", export_id)
        return {"id": export_id, "skipped": True}
    org_id = row.organization_id
    buffer = io.BytesIO()
    try:
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for table in Base.metadata.sorted_tables:
                if "organization_id" not in table.c:
                    continue
                columns = [c for c in table.c if c.name not in EXPORT_SECRET_COLUMNS]
                rows = db.execute(select(*columns).where(table.c.organization_id == org_id)).all()
                if not rows:
                    continue
                out = io.StringIO()
                writer = csv.writer(out)
                writer.writerow([c.name for c in columns])
                writer.writerows(rows)
                archive.writestr(f"{table.name}.csv", "﻿" + out.getvalue())
        path = storage.save(f"exports/{org_id}/{uuid.uuid4().hex}.zip", buffer.getvalue())
    except Exception as error:
        db.rollback()
        _finish_export(db, export_id, token, status="failed", error=f"{type(error).__name__}"[:200])
        raise
    if not _finish_export(db, export_id, token, status="done", path=path):
        storage.delete(path)
        logger.warning("اجرای کهنه خروجی %s کنار گذاشته شد و فایلش پاک شد", export_id)
        return {"id": export_id, "skipped": True}
    db.expire_all()
    return _export_out(db.get(TenantExport, export_id), None)


def clean_export_files(db: Session, now: datetime | None = None) -> int:
    """فایل نیمه‌نوشته (.tmp) و zipی که هیچ خروجی آماده‌ای به آن اشاره نمی‌کند، پس از گذشت lease پاک می‌شود."""
    root = storage.MEDIA_ROOT / "exports"
    if not root.is_dir():
        return 0
    cutoff = ((now or _now()) - _export_lease()).replace(tzinfo=timezone.utc).timestamp()
    kept = {p for (p,) in db.query(TenantExport.path).filter(TenantExport.status == "done", TenantExport.path.is_not(None)).all()}
    removed = 0
    for path in root.rglob("*"):
        if not path.is_file() or path.stat().st_mtime > cutoff:
            continue
        relative = path.relative_to(storage.MEDIA_ROOT).as_posix()
        if path.suffix == ".tmp" or relative not in kept:
            path.unlink()
            removed += 1
    return removed


def export_file(db: Session, user: User, organization_id: int, export_id: int):
    row = db.query(TenantExport).filter(TenantExport.id == export_id, TenantExport.organization_id == organization_id).first()
    if row is None or row.status != "done" or not row.path:
        raise NotFoundError("این خروجی آماده نیست.")
    # Historical and newly built exports can both contain employees' contacts.
    grant = _active_support_grant(db, user, organization_id, "contacts")
    path = storage.path_of(row.path)
    if path is None:
        raise NotFoundError("فایل این خروجی دیگر موجود نیست.")
    _record_contact_release(db, user, _org(db, organization_id), grant, "platform.org_export_download", "دریافت فایل خروجی سازمان",
                            export_id=row.id)
    return path


# ---------------------------------------------------------------------------
# چرخه خروج سازمان
# ---------------------------------------------------------------------------
def request_deprovision(db: Session, user: User, organization_id: int, reason: str, confirm_slug: str) -> dict:
    """سازمان همان لحظه بسته می‌شود و پس از مهلت داده شخصی پاک می‌شود. بدون خروجی تازه شروع نمی‌شود."""
    org = _org(db, organization_id)
    _confirm(org, confirm_slug)
    if org.deprovisioned_at is not None or org.deprovision_requested_at is not None:
        raise ConflictError("خروج این سازمان از قبل ثبت شده است.")
    fail_stale_exports(db, organization_id=org.id, commit=False)
    recent = db.query(TenantExport.id).filter(TenantExport.organization_id == org.id, TenantExport.status == "done", TenantExport.finished_at >= _now() - EXPORT_VALID).first()
    if recent is None:
        raise ConflictError("پیش از خروج، یک خروجی کامل تازه از داده سازمان بگیرید.")
    org.deprovision_requested_at, org.is_active = _now(), False
    _audit(db, user, "platform.org_deprovision", f"خروج سازمان «{org.name}» ثبت شد", org, reason)
    db.commit()
    return deprovision_status(org)


def cancel_deprovision(db: Session, user: User, organization_id: int, reason: str) -> dict:
    org = _org(db, organization_id)
    if org.deprovision_requested_at is None or org.deprovisioned_at is not None:
        raise ConflictError("خروج فعالی برای این سازمان نیست یا پاک‌سازی انجام شده است.")
    org.deprovision_requested_at, org.is_active = None, True
    _audit(db, user, "platform.org_deprovision_cancel", f"خروج سازمان «{org.name}» لغو شد", org, reason)
    db.commit()
    return deprovision_status(org)


def deprovision_status(org: Organization) -> dict:
    requested = org.deprovision_requested_at
    return {"requested_at": requested, "erase_after": requested + DEPROVISION_GRACE if requested else None, "erased_at": org.deprovisioned_at}


def erase_due(db: Session, now: datetime | None = None) -> int:
    now = now or _now()
    due = db.query(Organization).filter(Organization.deprovision_requested_at.is_not(None), Organization.deprovision_requested_at <= now - DEPROVISION_GRACE,
                                        Organization.deprovisioned_at.is_(None)).all()
    for org in due:
        erase_organization(db, org.id)
    return len(due)


ERASE_REASON = "پاک‌سازی پس از خروج سازمان"


def _record_deleted_evidence_files(db: Session, organization_id: int) -> None:
    """فقط فایلی که واقعاً از دیسک رفته است «پاک‌شده» ثبت می‌شود."""
    rows = db.query(DeliveryEvidence.id, DeliveryEvidence.storage_key).filter(DeliveryEvidence.organization_id == organization_id).execution_options(
        skip_tenant_filter=True).all()
    now = _now()
    for evidence_id, key in rows:
        if storage.path_of(key) is None:
            db.add(DeliveryEvidenceEvent(organization_id=organization_id, evidence_id=evidence_id, event_type="file_deleted", reason=ERASE_REASON, at=now))
        else:
            logger.error("فایل مدرک پس از پاک‌سازی سازمان باقی ماند: evidence_id=%s", evidence_id)
    db.commit()


def _redact_delivery_evidence(db: Session, organization_id: int) -> None:
    """ردیف مدرک دست نمی‌خورد: توضیح جدا حذف می‌شود و این حذف با رویداد فقط‌افزودنی ثبت می‌شود."""
    now = _now()
    notes = {evidence_id for (evidence_id,) in db.query(DeliveryEvidenceNote.evidence_id).filter(
        DeliveryEvidenceNote.organization_id == organization_id).execution_options(skip_tenant_filter=True).all()}
    for evidence_id in notes:
        db.add(DeliveryEvidenceEvent(organization_id=organization_id, evidence_id=evidence_id, event_type="note_redacted", reason=ERASE_REASON, at=now))
    db.query(DeliveryEvidenceNote).filter(DeliveryEvidenceNote.organization_id == organization_id).execution_options(
        skip_tenant_filter=True).delete(synchronize_session=False)
    db.flush()


def erase_organization(db: Session, organization_id: int) -> None:
    """داده شخصی و فایل‌ها پاک می‌شود؛ اسناد انبار و گزارش فعالیت که عمداً غیرقابل‌تغییرند می‌مانند. اجرای دوباره بی‌اثر است."""
    org = _org(db, organization_id)
    db.query(OutboundMessage).filter(OutboundMessage.organization_id == organization_id).delete(synchronize_session=False)
    users = db.query(User).filter(User.organization_id == organization_id).execution_options(skip_tenant_filter=True).all()
    user_ids = [u.id for u in users]
    if user_ids:
        db.query(AuthSession).filter(AuthSession.user_id.in_(user_ids)).delete(synchronize_session=False)
    for user in users:
        user.username, user.email, user.full_name, user.is_active = f"deleted-{user.id}", None, None, False
        user.hashed_password, user.totp_secret, user.totp_enabled_at = "!", None, None
        user.token_version = (user.token_version or 0) + 1
    db.flush()
    _redact_delivery_evidence(db, organization_id)
    for table in Base.metadata.sorted_tables:
        if "organization_id" not in table.c or table.name in IMMUTABLE_TABLES or table.name == "users":
            continue
        values = {}
        for column in table.c:
            if column.name in PII_COLUMNS:
                if column.nullable:
                    values[column.name] = None
                elif column.type.python_type is str:
                    values[column.name] = "حذف‌شده"
        if values:
            db.execute(table.update().where(table.c.organization_id == organization_id).values(**values))
    for customer in db.query(Customer).filter(Customer.organization_id == organization_id).execution_options(skip_tenant_filter=True).all():
        customer.name, customer.mobile, customer.email = "حذف‌شده", f"{customer.id:011d}"[-11:], None
    db.query(Ticket).filter(Ticket.organization_id == organization_id).execution_options(skip_tenant_filter=True).update({Ticket.access_token: None}, synchronize_session=False)
    db.query(TicketMessage).filter(TicketMessage.organization_id == organization_id).execution_options(skip_tenant_filter=True).update({TicketMessage.author_name: None}, synchronize_session=False)
    db.execute(text("UPDATE customer_requests SET payload = '{}' WHERE organization_id = :org"), {"org": organization_id})
    org.logo_path, org.deprovisioned_at, org.is_active = None, _now(), False
    db.commit()
    root = storage.MEDIA_ROOT.resolve()
    for folder in ("deliveries", "tickets", "drivers", "organizations"):
        target = (root / folder / str(organization_id)).resolve()
        if root in target.parents and target.is_dir():
            shutil.rmtree(target, ignore_errors=True)
    _record_deleted_evidence_files(db, organization_id)
