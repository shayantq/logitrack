import os
from pathlib import Path
from contextlib import asynccontextmanager
import logging
import re
import secrets
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, OperationalError, TimeoutError as PoolTimeoutError

from app.database import db_dependency
from app.core.http_security import (
    GA_DOCUMENT, GA_REFERRER_POLICY, SecurityHeadersMiddleware, build_csp, install_access_log_redaction, private_response,
)
from app.core.offline_queues import wrapping_public_key
from app.core.observability import MetricsMiddleware, configure_logging, render_metrics
from app.core.request_context import RequestContextMiddleware, request_id
from app.core.security import enforce_production_settings, is_production
from app.core.site_metadata import ANALYTICS_PAGES, INDEX_TITLE, NO_INDEX, PUBLIC_PAGES, SITE_ORIGIN, page_head, sitemap_xml
from app.core.validation_messages import translate
from app.core.tenancy import TenantIsolationError, set_system_scope
from app.services.stock_ledger import LedgerViolationError

from app.routers import (
    auth, passkeys, inventory, orders, users, vehicles, reports, warehouses, notifications, platform,
    organization, organization_requests, drivers, dispatch, driver_portal, performance, tracking, routes, tickets, stocktakes, catalog, replenishment,
    partners, wms, locations, inbound, fulfillment, control, demo, planning, action_center, exceptions as exceptions_router, field_ops,
)

# ------------------------------------------------------------------------------
# رابط کاربری: خروجی build اپ React (داخل داکر: /code/frontend/dist)
# ------------------------------------------------------------------------------
logger = logging.getLogger("pasineh")
BASE_DIR = Path(__file__).resolve().parent
FRONTEND_DIST = Path(os.getenv("FRONTEND_DIST", BASE_DIR.parent / "frontend" / "dist"))
SPA_INDEX = FRONTEND_DIST / "index.html"
_SITE_URL = urlsplit(SITE_ORIGIN)
_GA_HOSTS = (_SITE_URL.netloc, f"{_SITE_URL.netloc}:443")
_GA_ID = re.compile(r"G-[A-Z0-9]{10}")

@asynccontextmanager
async def lifespan(app: FastAPI):
    # ⚠️ توجه: دیگر از Base.metadata.create_all() استفاده نمی‌شود.
    # ساخت و به‌روزرسانی جدول‌ها اکنون کاملاً به عهده‌ی Alembic است:
    #   docker compose exec web alembic upgrade head
    yield


# سرور اصلی با کلید JWT یا رمز دیتابیس ناامن بالا نمی‌آید (app/core/security.py)
enforce_production_settings()
install_access_log_redaction()
configure_logging()

# مستندات API فقط در توسعه و تست؛ در سرور اصلی نقشه کامل API در دسترس عموم نیست
_PRODUCTION = is_production()
app = FastAPI(
    title="🏢 رابط برنامه‌نویسی پسینه",
    version="2.1.0",
    docs_url=None if _PRODUCTION else "/docs",
    redoc_url=None if _PRODUCTION else "/redoc",
    openapi_url=None if _PRODUCTION else "/openapi.json",
    lifespan=lifespan
)

# IP و مرورگر هر درخواست برای گزارش فعالیت (app/services/audit_service.py)
app.add_middleware(MetricsMiddleware)
app.add_middleware(RequestContextMiddleware)
# هدرهای امنیتی، CSP اجرایی و no-store برای پاسخ‌های حساس (app/core/http_security.py)
app.add_middleware(SecurityHeadersMiddleware, csp=build_csp(SPA_INDEX), development_docs=not _PRODUCTION)

# فرانت‌اند از همین سرور سرو می‌شود (same-origin) و به CORS نیازی ندارد.
# اگر کلاینت دیگری روی دامنه جدا دارید، آدرس‌هایش را با کاما در CORS_ORIGINS بنویسید.
# توکن در هدر Authorization ارسال می‌شود، نه کوکی؛ پس allow_credentials لازم نیست.
CORS_ORIGINS = [o.strip() for o in os.getenv("CORS_ORIGINS", "").split(",") if o.strip()]
if CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ORIGINS,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

# ------------------------------------------------------------------------------
# اپ React کل رابط کاربری است: صفحه اصلی (/)، فرم درخواست (/request) و پنل‌ها (/app/...).
# همه این مسیرها پوستهٔ React را با فرادادهٔ مسیر می‌گیرند.
# ------------------------------------------------------------------------------

# مرورگر index.html را کش نکند تا بعد از هر به‌روزرسانی، نسخه جدید بدون Ctrl+F5 دیده شود
NO_CACHE = {"Cache-Control": "no-cache, must-revalidate"}

if (FRONTEND_DIST / "assets").exists():
    # نام فایل‌ها هش دارند؛ پس کش طولانی برایشان امن است
    app.mount("/assets", StaticFiles(directory=str(FRONTEND_DIST / "assets")), name="assets")


@app.get("/request", include_in_schema=False)
@app.get("/join/{code}", include_in_schema=False)
@app.get("/rate/{code}", include_in_schema=False)
@app.get("/track", include_in_schema=False)
@app.get("/track/{code}", include_in_schema=False)
@app.get("/support/{token}", include_in_schema=False)
@app.get("/app", include_in_schema=False)
@app.get("/app/{path:path}", include_in_schema=False)
def serve_react_app(request: Request):
    try:
        index_html = SPA_INDEX.read_text(encoding="utf-8")
    except FileNotFoundError:
        return JSONResponse(status_code=404, content={"error": "اپ React ساخته نشده است (cd frontend && npm run build)."})
    path = request.url.path.rstrip("/") or "/"
    headers = NO_CACHE if path in PUBLIC_PAGES else {"Cache-Control": "no-store", "X-Robots-Tag": NO_INDEX}
    if path == "/app" or path.startswith("/app/"):
        index_html = index_html.replace("<head>", f'<head>\n    <meta name="pasineh-offline-wrap-key" content="{wrapping_public_key()}">', 1)
    if (_PRODUCTION and request.url.scheme == _SITE_URL.scheme and request.url.netloc.lower() in _GA_HOSTS
            and os.getenv("VITE_GA_ENABLED") == "true"
            and _GA_ID.fullmatch(os.getenv("VITE_GA_MEASUREMENT_ID", ""))):
        document = "marketing" if path in ANALYTICS_PAGES else "application"
        request.scope[GA_DOCUMENT] = document
        index_html = index_html.replace('<html lang="fa" dir="rtl">', f'<html lang="fa" dir="rtl" data-ga-document="{document}">', 1)
        index_html = index_html.replace("<head>", f'<head>\n    <meta name="referrer" content="{GA_REFERRER_POLICY}">', 1)
    return HTMLResponse(index_html.replace(INDEX_TITLE, page_head(path), 1), headers=headers)


for _page_path in PUBLIC_PAGES:
    app.add_api_route(_page_path, serve_react_app, methods=["GET"], include_in_schema=False)


@app.get("/sitemap.xml", include_in_schema=False)
def public_sitemap():
    return Response(sitemap_xml(), media_type="application/xml", headers=NO_CACHE)


@app.get("/robots.txt", include_in_schema=False)
def public_robots():
    return PlainTextResponse(f"User-agent: *\nAllow: /\nSitemap: {SITE_ORIGIN}/sitemap.xml\n", headers=NO_CACHE)


PUBLIC_FILES = {
    "favicon.svg": "image/svg+xml", "og.png": "image/png", "manifest.webmanifest": "application/manifest+json",
    "apple-touch-icon.png": "image/png", "icon-192.png": "image/png", "icon-512.png": "image/png",
    "icon-maskable-512.png": "image/png",
}


DRIVER_OFFLINE_FILES = {
    "driver-offline-sw.js": "application/javascript",
    "driver-offline.js": "application/javascript",
    "driver-offline.html": "text/html",
}


@app.get("/driver-offline-sw.js", include_in_schema=False)
@app.get("/driver-offline.js", include_in_schema=False)
@app.get("/driver-offline.html", include_in_schema=False)
def serve_driver_offline_file(request: Request):
    name = request.url.path.lstrip("/")
    path = FRONTEND_DIST / name
    if path.is_file():
        headers = {**NO_CACHE, "X-Robots-Tag": NO_INDEX} if name.endswith(".html") else NO_CACHE
        return FileResponse(str(path), media_type=DRIVER_OFFLINE_FILES[name], headers=headers)
    raise HTTPException(status_code=404, detail="یافت نشد.")


@app.get("/favicon.svg", include_in_schema=False)
@app.get("/og.png", include_in_schema=False)
@app.get("/manifest.webmanifest", include_in_schema=False)
@app.get("/apple-touch-icon.png", include_in_schema=False)
@app.get("/icon-192.png", include_in_schema=False)
@app.get("/icon-512.png", include_in_schema=False)
@app.get("/icon-maskable-512.png", include_in_schema=False)
def serve_public_file(request: Request):
    """فایل‌های ثابت ریشه سایت: آیکن‌ها، manifest نصب روی گوشی (PWA) و تصویر پیش‌نمایش لینک."""
    name = request.url.path.lstrip("/")
    path = FRONTEND_DIST / name
    if path.exists():
        return FileResponse(str(path), media_type=PUBLIC_FILES[name], headers={"Cache-Control": "public, max-age=86400"})
    return JSONResponse(status_code=404, content={"error": "یافت نشد."})


# آدرس‌های قدیمی → اپ جدید (بوکمارک‌ها و لینک‌های قبلی کار می‌کنند)
OLD_PAGE_REDIRECTS = {
    "/login": "/app/login", "/dashboard": "/app/", "/manager": "/app/inventory",
    "/driver": "/app/driver", "/platform": "/app/platform",
}
for _old, _new in OLD_PAGE_REDIRECTS.items():
    app.add_api_route(_old, (lambda target=_new: RedirectResponse(target, status_code=307)),
                      methods=["GET"], include_in_schema=False)


@app.get("/legacy/{page}", include_in_schema=False)
def legacy_redirect(page: str):
    """پنل‌های HTML قدیمی حذف شده‌اند؛ لینک‌های ذخیره‌شده به معادل جدیدشان می‌روند."""
    return RedirectResponse(OLD_PAGE_REDIRECTS.get(f"/{page}", "/app/"), status_code=307)


@app.get("/health", include_in_schema=False)
def health_check(db: db_dependency):
    """برای healthcheck داکر و مانیتورینگ: سرور بالاست و به دیتابیس وصل است."""
    db.execute(text("SELECT 1"))
    return {"status": "ok"}


@app.get("/internal/metrics", include_in_schema=False)
def internal_metrics(request: Request, db: db_dependency):
    """بدون METRICS_TOKEN این مسیر وجود ندارد. توکن نادرست هم همان ۴۰۴ را می‌گیرد تا وجود مسیر لو نرود."""
    token = os.getenv("METRICS_TOKEN", "").strip()
    scheme, _, provided = request.headers.get("authorization", "").partition(" ")
    if not token or scheme.lower() != "bearer" or not secrets.compare_digest(provided.strip().encode(), token.encode()):
        raise HTTPException(status_code=404)
    set_system_scope(db)
    return Response(render_metrics(db), media_type="text/plain; version=0.0.4")


# اتصال روترهای API
app.include_router(auth.router)
app.include_router(passkeys.router)
app.include_router(users.router)
app.include_router(inventory.router)
app.include_router(orders.router)
app.include_router(vehicles.router)
app.include_router(reports.router)
app.include_router(warehouses.router)
app.include_router(notifications.router)
app.include_router(platform.router)
app.include_router(organization.router)
app.include_router(organization_requests.router)
app.include_router(drivers.public_router)
app.include_router(drivers.onboarding_router)
app.include_router(drivers.admin_router)
app.include_router(dispatch.router)
app.include_router(driver_portal.driver_router)
app.include_router(driver_portal.admin_router)
app.include_router(performance.router)
app.include_router(tracking.router)
app.include_router(exceptions_router.router)
app.include_router(exceptions_router.approvals)
app.include_router(field_ops.router)
app.include_router(field_ops.public_router)
app.include_router(action_center.router)
app.include_router(routes.router)
app.include_router(tickets.router)
app.include_router(tickets.platform_router)
app.include_router(tickets.public_router)
app.include_router(stocktakes.router)
app.include_router(catalog.router)
app.include_router(replenishment.router)
app.include_router(partners.router)
app.include_router(wms.router)
app.include_router(locations.router)
app.include_router(inbound.router)
app.include_router(inbound.quality_router)
app.include_router(inbound.putaway_router)
app.include_router(fulfillment.backorders)
app.include_router(fulfillment.transfers)
app.include_router(fulfillment.replenishment)
app.include_router(fulfillment.picking)
app.include_router(fulfillment.shipping)
app.include_router(fulfillment.dispositions)
app.include_router(control.permissions)
app.include_router(control.analytics)
app.include_router(control.valuation)
app.include_router(control.labels)
app.include_router(control.scan)
app.include_router(control.readiness)
app.include_router(control.workflow)
app.include_router(planning.purchase)
app.include_router(planning.planning)
app.include_router(demo.router)


# محافظ‌های لایه داده آخرین سدند (سرویس‌ها پیش از آن خطای خوانا می‌دهند)؛ اگر کدی از آن‌ها رد شود،
# درخواست با پیام روشن رد می‌شود و هیچ تغییری ذخیره نمی‌شود.
@app.exception_handler(TenantIsolationError)
async def tenant_isolation_handler(request: Request, exc: TenantIsolationError):
    return JSONResponse(status_code=403, content=_error_body(403, "دسترسی به داده سازمان دیگر مجاز نیست."))


@app.exception_handler(LedgerViolationError)
async def ledger_violation_handler(request: Request, exc: LedgerViolationError):
    return JSONResponse(status_code=409, content=_error_body(409, str(exc)))


# قیدهای یکتای دیتابیس آخرین سد درخواست‌های هم‌زمان‌اند (مثلاً یک سریال در دو انبار در یک لحظه)
_CONSTRAINT_MESSAGES = {
    "uq_stock_balances_serial": "این شماره سریال همین الان در موجودی ثبت شد؛ سریال تکراری پذیرفته نمی‌شود.",
    "uq_inbound_receipts_partner_ref": "رسید دیگری با همین شماره بارنامه/حواله برای این طرف همین الان ثبت شد.",
}


@app.exception_handler(IntegrityError)
async def integrity_error_handler(request: Request, exc: IntegrityError):
    message = next((m for name, m in _CONSTRAINT_MESSAGES.items() if name in str(exc.orig)),
                   "این تغییر با داده‌ای که هم‌زمان ثبت شد تداخل دارد؛ دوباره تلاش کنید.")
    return JSONResponse(status_code=409, content=_error_body(409, message))


@app.exception_handler(PoolTimeoutError)
async def database_pool_handler(request: Request, exc: PoolTimeoutError):
    logger.error("pool اتصال دیتابیس پر است")
    return JSONResponse(status_code=503, content=_error_body(503, "سرور الان مشغول است؛ چند لحظه دیگر دوباره امتحان کنید."))


@app.exception_handler(OperationalError)
async def database_busy_handler(request: Request, exc: OperationalError):
    # پایان مهلت قفل یا کوئری (app/database.py): موفقیت ساختگی نشان نمی‌دهیم و کاربر می‌تواند دوباره امتحان کند
    if type(exc.orig).__name__ in ("LockNotAvailable", "QueryCanceled", "DeadlockDetected", "SerializationFailure"):
        return JSONResponse(status_code=503, content=_error_body(503, "سرور الان مشغول است؛ چند لحظه دیگر دوباره امتحان کنید."))
    raise exc


# ------------------------------------------------------------------------------
# قالب یکسان خطا (فصل ۲۱): {"detail": پیام فارسی، "code": نوع خطا، "request_id": شناسه پیگیری}
# شناسه پیگیری در هدر X-Request-ID هم برمی‌گردد و در لاگ سرور ثبت می‌شود تا پشتیبانی خطا را پیدا کند.
# ------------------------------------------------------------------------------
ERROR_CODES = {400: "business_rule", 401: "unauthenticated", 403: "forbidden", 404: "not_found", 409: "conflict",
               410: "gone", 413: "too_large", 422: "validation", 429: "rate_limited"}


def _error_body(status_code: int, detail) -> dict:
    return {"detail": detail, "code": ERROR_CODES.get(status_code, "error" if status_code < 500 else "server_error"),
            "request_id": request_id.get()}


@app.exception_handler(StarletteHTTPException)
async def http_error_handler(request: Request, exc: StarletteHTTPException):
    return JSONResponse(status_code=exc.status_code, content=_error_body(exc.status_code, exc.detail),
                        headers=getattr(exc, "headers", None))


@app.exception_handler(RequestValidationError)
async def validation_error_handler(request: Request, exc: RequestValidationError):
    # متن انگلیسی Pydantic به جمله فارسی با نام فیلد تبدیل می‌شود (app/core/validation_messages.py)
    return JSONResponse(status_code=422, content=_error_body(422, jsonable_encoder(translate(exc.errors()))))


@app.exception_handler(Exception)
async def unexpected_error_handler(request: Request, exc: Exception):
    # این هندلر بیرون از middleware اجرا می‌شود؛ شناسه پیگیری همین‌جا ساخته و در لاگ و پاسخ هر دو ثبت می‌شود
    rid = request_id.get() or secrets.token_hex(6)
    logger.exception("خطای پیش‌بینی‌نشده در %s %s (request_id=%s)", request.method, request.url.path, rid)
    body = _error_body(500, f"خطای غیرمنتظره سرور؛ با کد پیگیری {rid} به پشتیبانی اطلاع دهید. هیچ تغییری ذخیره نشد.")
    body["request_id"] = rid
    headers = {"X-Request-ID": rid}
    if private_response(request.scope):
        headers["Cache-Control"] = "no-store"
    return JSONResponse(status_code=500, content=body, headers=headers)
