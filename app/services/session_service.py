"""
نشست ماندگار ورود — توکن دسترسی کوتاه (پیش‌فرض ۳۰ دقیقه) + توکن تمدید در کوکی HttpOnly.

- توکن تمدید تصادفی است و فقط هش SHA-256 آن ذخیره می‌شود؛ جاوااسکریپت صفحه هرگز آن را نمی‌بیند (XSS).
- هر تمدید توکن را عوض می‌کند (چرخش). اگر توکن جایگزین‌شده دوباره بیاید، یعنی دزدیده شده است و کل
  خانواده نشست باطل می‌شود؛ مگر در چند ثانیه اول (دو زبانه هم‌زمان تمدید کرده‌اند) که فقط توکن دسترسی تازه می‌گیرد.
- «مرا به خاطر بسپار»: کوکی ماندگار ۳۰ روزه (با سقف بیکاری ۷ روز)؛ بدون آن، کوکی با بستن مرورگر پاک می‌شود
  و نشست حداکثر ۱۲ ساعت (و ۲ ساعت بیکاری) اعتبار دارد. کارکنان پلتفرم هیچ‌وقت ماندگار نمی‌شوند.
- تغییر رمز، بازنشانی، غیرفعال‌سازی، فعال‌سازی MFA اجباری و غیرفعال شدن سازمان همه نشست‌های قبلی را بی‌اثر می‌کند.
"""
import hashlib
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from fastapi import Request, Response
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.core import request_context
from app.core.security import ACCESS_TOKEN_EXPIRE_MINUTES, create_access_token, is_production
from app.core.tenancy import SKIP_TENANT_FILTER, lookup_scope, set_principal
from app.models import AuthSession, User

COOKIE_NAME = "pasineh_refresh"
COOKIE_PATH = "/auth"
REMEMBER_DAYS = 30
REMEMBER_IDLE = timedelta(days=7)
SESSION_HOURS = 12
SESSION_IDLE = timedelta(hours=2)
REUSE_GRACE = timedelta(seconds=30)
PLATFORM_ROLES = {"platform_admin", "platform_support"}


class SessionInvalid(Exception):
    pass


@dataclass
class Issued:
    user: User
    token_version: int        # نسخه‌ای که اعتبارسنجی شد، حتی اگر commit مدل را از نو بخواند
    family: str
    token: str | None          # None یعنی کوکی فعلی مرورگر معتبر است و عوض نمی‌شود
    remember: bool
    expires_at: datetime


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _role(user: User) -> str:
    return getattr(user.role, "value", user.role)


def _new_row(db: Session, user: User, token_version: int, family: str, remember: bool, expires_at: datetime) -> str:
    token = secrets.token_urlsafe(32)
    now = _now()
    row = AuthSession(user_id=user.id, family=family, token_hash=_hash(token), remember=remember,
                      token_version=token_version, created_at=now, last_used_at=now, expires_at=expires_at,
                      ip=request_context.client_ip.get(), user_agent=request_context.user_agent.get())
    db.add(row)
    return token


def start(db: Session, user: User, remember: bool, token_version: int) -> Issued:
    remember = remember and _role(user) not in PLATFORM_ROLES
    expires = _now() + (timedelta(days=REMEMBER_DAYS) if remember else timedelta(hours=SESSION_HOURS))
    family = secrets.token_hex(16)
    token = _new_row(db, user, token_version, family, remember, expires)
    db.commit()
    return Issued(user, token_version, family, token, remember, expires)


def access_payload(issued: Issued) -> dict:
    lifetime = min(timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES), issued.expires_at - _now())
    token = create_access_token(issued.user.username, issued.user.id, lifetime,
                                issued.token_version, session_family=issued.family, organization_id=issued.user.organization_id)
    return {"access_token": token, "token_type": "bearer", "expires_in": max(0, int(lifetime.total_seconds()))}


def _lock_family(db: Session, family: str) -> None:
    # چرخش و خروج روی یک ردیف ثابت قفل می‌شوند تا خروج، نشست تازه‌ای را که هم‌زمان ساخته شد جا نگذارد.
    db.execute(select(AuthSession.id).where(AuthSession.family == family).order_by(AuthSession.id).limit(1).with_for_update())


def _revoke_family(db: Session, family: str) -> None:
    _lock_family(db, family)
    db.execute(update(AuthSession).where(AuthSession.family == family, AuthSession.revoked_at.is_(None))
               .values(revoked_at=_now()))
    db.commit()


def _public_token_session(db: Session, token: str) -> AuthSession | None:
    token_hash = _hash(token)
    with lookup_scope(db, "session_token", token_hash):
        return db.query(AuthSession).filter(AuthSession.token_hash == token_hash).first()


def refresh(db: Session, token: str | None) -> Issued:
    if not token:
        raise SessionInvalid()
    row = _public_token_session(db, token)
    if row is None:
        raise SessionInvalid()
    family, user_id = row.family, row.user_id
    set_principal(db, user_id)
    _lock_family(db, family)
    db.refresh(row)
    if row.revoked_at is not None:
        raise SessionInvalid()
    now = _now()
    token_version, remember, expires_at = row.token_version, row.remember, row.expires_at
    user = db.query(User).filter(User.id == user_id).execution_options(**SKIP_TENANT_FILTER).first()
    if user is not None:
        set_principal(db, user.id, user.organization_id)
    idle = REMEMBER_IDLE if remember else SESSION_IDLE
    if (user is None or user.is_active is False or user.token_version != token_version
            or (user.organization_id is not None and (user.organization is None or not user.organization.is_active))
            or expires_at <= now or row.last_used_at + idle <= now):
        _revoke_family(db, family)
        raise SessionInvalid()
    if row.replaced_at is not None:
        if now - row.replaced_at <= REUSE_GRACE:
            return Issued(user, token_version, family, None, remember, expires_at)  # زبانه دیگر همین الان تمدید کرده است
        _revoke_family(db, family)
        raise SessionInvalid()
    row.replaced_at, row.last_used_at = now, now
    new_token = _new_row(db, user, token_version, family, remember, expires_at)
    db.commit()
    return Issued(user, token_version, family, new_token, remember, expires_at)


def end(db: Session, token: str | None) -> None:
    if not token:
        return
    row = _public_token_session(db, token)
    if row is not None:
        set_principal(db, row.user_id)
        _revoke_family(db, row.family)


def active_for(db: Session, user: User) -> list[AuthSession]:
    now = _now()
    return (db.query(AuthSession)
            .filter(AuthSession.user_id == user.id, AuthSession.revoked_at.is_(None), AuthSession.replaced_at.is_(None),
                    AuthSession.expires_at > now, AuthSession.token_version == (user.token_version or 0))
            .order_by(AuthSession.last_used_at.desc()).all())


def family_remember_setting(db: Session, user: User, family: str) -> bool | None:
    return db.query(AuthSession.remember).filter(
        AuthSession.user_id == user.id, AuthSession.family == family, AuthSession.token_version == user.token_version,
        AuthSession.revoked_at.is_(None), AuthSession.replaced_at.is_(None), AuthSession.expires_at > _now(),
    ).limit(1).scalar()


def revoke_for(db: Session, user: User, session_id: int) -> bool:
    row = db.query(AuthSession).filter(AuthSession.id == session_id, AuthSession.user_id == user.id).first()
    if row is None:
        return False
    _revoke_family(db, row.family)
    return True


def remembered(db: Session, token: str | None) -> bool:
    if not token:
        return False
    row = db.query(AuthSession).filter(AuthSession.token_hash == _hash(token)).first()
    return bool(row and row.remember)


def set_cookie(request: Request, response: Response, issued: Issued) -> None:
    if issued.token is None:
        return
    max_age = int((issued.expires_at - _now()).total_seconds()) if issued.remember else None
    set_refresh_cookie(request, response, issued.token, max_age)


def set_refresh_cookie(request: Request, response: Response, token: str, max_age: int | None = None) -> None:
    response.set_cookie(COOKIE_NAME, token, max_age=max_age, path=COOKIE_PATH, httponly=True,
                        secure=is_production() or request.url.scheme == "https", samesite="strict")


def clear_cookie(request: Request, response: Response) -> None:
    response.delete_cookie(COOKIE_NAME, path=COOKIE_PATH, httponly=True,
                           secure=is_production() or request.url.scheme == "https", samesite="strict")


def current_family(db: Session, token: str | None) -> str | None:
    if not token:
        return None
    row = db.query(AuthSession).filter(AuthSession.token_hash == _hash(token)).first()
    return row.family if row else None


def active_browser_family(db: Session, user: User, token: str | None) -> str | None:
    if not token:
        return None
    row = db.query(AuthSession).filter(
        AuthSession.token_hash == _hash(token), AuthSession.user_id == user.id,
        AuthSession.token_version == user.token_version, AuthSession.revoked_at.is_(None),
        AuthSession.replaced_at.is_(None), AuthSession.expires_at > _now(),
    ).first()
    if row and row.last_used_at + (REMEMBER_IDLE if row.remember else SESSION_IDLE) > _now():
        return row.family
    return None
