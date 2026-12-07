"""
نسخه نمایشی خصوصی: یک دیتابیس جدا (DEMO_DATABASE_URL) با یک سازمان فرضی که فقط با لینک مخفی باز می‌شود.

  • لینک: /app/d/<DEMO_ACCESS_TOKEN> — بدون ورود، مستقیم داشبورد ادمین سازمان فرضی. تا توکن تنظیم نشود، دمو وجود ندارد.
  • هر درخواستی که توکن ورودش ادعای demo دارد به دیتابیس دمو می‌رود؛ دیتابیس اصلی هرگز دیده نمی‌شود.
  • محدودیت‌ها سمت سرور: فقط چرخه‌های اصلی قابل ثبت‌اند؛ خروجی، دانلود، تنظیمات و مدیریت کاربران بسته است.
  • هر ۳۰ دقیقه دیتابیس از روی قالب از نو ساخته می‌شود (app/demo_db.py).
"""
from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import time
from functools import lru_cache

from fastapi import HTTPException, Request
from jose import JWTError, jwt
from sqlalchemy import create_engine

from app.database import connect_args
from sqlalchemy.orm import sessionmaker

from app.core.security import ACCESS_TOKEN_EXPIRE_MINUTES, ALGORITHM, SECRET_KEY

DEMO_USERNAME = "arya_admin"
RESET_MINUTES = 30
SESSION_HOURS = 6
COOKIE_PREFIX = "demo."
RESTRICTED = "این بخش در نسخه نمایشی غیرفعال است."

# نوشتن‌های مجاز: چرخه اصلی سفارش، انبار، رانندگان و پشتیبانی
_ALLOWED_WRITES = [re.compile(p) for p in (
    r"POST /orders/?", r"PUT /orders/\d+/(status|assign)", r"POST /orders/\d+/checkpoints", r"POST /dispatch/suggest",
    r"POST /backorders/allocate",
    r"POST /inbound/receipts/\d+/(receive|close)", r"POST /quality/inspections",
    r"POST /putaway/tasks/\d+/(execute|suggest)",
    r"POST /picking/lists", r"POST /picking/lines/\d+/(pick|short)",
    r"POST /shipping/orders/\d+/pack", r"POST /shipping/shipments(/\d+/dispatch)?",
    r"POST /stocktakes/?", r"POST /stocktakes/\d+/(submit|approve|recount|lines)", r"PUT /stocktakes/\d+/lines/\d+",
    r"POST /drivers/applications/\d+/(approve|reject)", r"POST /driver-requests/\d+/(approve|reject)",
    r"POST /tickets/?", r"PATCH /tickets/\d+", r"POST /tickets/\d+/(messages|resolve|close|escalate)",
    r"PUT /notifications/(\d+/read|read-all)", r"DELETE /notifications(/\d+)?",
    r"PUT /users/me/tours/[a-z0-9_-]+", r"DELETE /users/me/tours",
    r"POST /auth/offline-queue-key",
)]
# خواندن‌های بسته: خروجی و دانلود، مالی و ارزش، تنظیمات، کاربران، دفتر و اسناد کامل
_BLOCKED_READS = re.compile(
    r"^/(reports/(?!stats$)|catalog/(export|template)|labels/|readiness|permissions|workflows|valuation"
    r"|users/(activity-log|\d+)|replenishment/(capital-plan|policy)|inventory/(ledger-check|movements|documents|stock-card|reservations)"
    r"|wms/|shipping/orders/\d+/packing-slip|platform)"
)


def enabled() -> bool:
    return len(access_token()) >= 24 and bool(database_url())


def access_token() -> str:
    return os.getenv("DEMO_ACCESS_TOKEN", "").strip()


def database_url() -> str:
    url = os.getenv("DEMO_DATABASE_URL", "").strip()
    return url.replace("postgresql://", "postgresql+psycopg://", 1) if url.startswith("postgresql://") else url


def token_matches(candidate: str) -> bool:
    return enabled() and hmac.compare_digest(candidate.encode(), access_token().encode())


def _link_fingerprint() -> str:
    return hmac.digest(SECRET_KEY.encode(), b"demo-session:" + access_token().encode(), "sha256").hex()


def new_browser_session() -> tuple[str, int]:
    deadline = int(time.time()) + SESSION_HOURS * 3600
    token = jwt.encode({"demo_session": _link_fingerprint(), "exp": deadline, "nonce": secrets.token_hex(16)},
                       SECRET_KEY, algorithm=ALGORITHM)
    return COOKIE_PREFIX + token, deadline


def is_demo_cookie(token: str | None) -> bool:
    return bool(token and token.startswith(COOKIE_PREFIX))


def browser_session_deadline(cookie: str) -> int | None:
    if not enabled() or not is_demo_cookie(cookie):
        return None
    try:
        claims = jwt.decode(cookie.removeprefix(COOKIE_PREFIX), SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        return None
    fingerprint, deadline = claims.get("demo_session"), claims.get("exp")
    if (isinstance(fingerprint, str) and hmac.compare_digest(fingerprint.encode(), _link_fingerprint().encode())
            and isinstance(deadline, int) and deadline > time.time()):
        return deadline
    return None


def browser_session_id(cookie: str) -> str:
    return hashlib.sha256(cookie.encode()).hexdigest()


def access_payload(deadline: int, cookie: str) -> dict:
    from app.core.tenancy import lookup_scope
    from app.models import User

    with session_factory()() as db:
        with lookup_scope(db, "username", DEMO_USERNAME):
            user = db.query(User).filter(User.username == DEMO_USERNAME).first()
        if user is None:
            raise HTTPException(status_code=503, detail="نسخه نمایشی در حال آماده‌سازی است. چند دقیقه دیگر دوباره امتحان کنید.")
        now = int(time.time())
        expiry = min(deadline, now + ACCESS_TOKEN_EXPIRE_MINUTES * 60)
        token = jwt.encode({"sub": user.username, "id": user.id, "tv": user.token_version or 0, "demo": True,
                            "exp": expiry, "org": user.organization_id, "demo_sid": browser_session_id(cookie)},
                           SECRET_KEY, algorithm=ALGORITHM)
    return {"access_token": token, "token_type": "bearer", "expires_in": max(0, expiry - now)}


@lru_cache(maxsize=1)
def session_factory():
    # pool_pre_ping: هر ۳۰ دقیقه دیتابیس دمو از نو ساخته می‌شود و اتصال‌های قبلی قطع می‌شوند
    return sessionmaker(autocommit=False, autoflush=False, bind=create_engine(database_url(), pool_pre_ping=True, pool_size=3,
                                                                                  connect_args=connect_args(database_url())))


def is_demo_request(request: Request | None) -> bool:
    if request is None or not enabled():
        return False
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        return False
    try:
        return jwt.decode(auth[7:], SECRET_KEY, algorithms=[ALGORITHM]).get("demo") is True
    except JWTError:
        return False


def guard(method: str, path: str) -> None:
    """فقط کارهای مجاز نسخه نمایشی؛ بقیه با پیام روشن رد می‌شوند."""
    path = path.rstrip("/") or "/"
    if method in ("GET", "HEAD", "OPTIONS"):
        if _BLOCKED_READS.match(path):
            raise HTTPException(status_code=403, detail=RESTRICTED)
        return
    if not any(p.fullmatch(f"{method} {path}") for p in _ALLOWED_WRITES):
        raise HTTPException(status_code=403, detail=RESTRICTED)


def is_demo_session(db) -> bool:
    return bool(db is not None and db.info.get("demo"))
