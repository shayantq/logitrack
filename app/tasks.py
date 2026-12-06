"""
تسک‌های پس‌زمینه (Celery Tasks)
این توابع در کانتینر celery_worker اجرا می‌شوند، نه در کانتینر web — یعنی
تولید یک گزارش سنگین (اکسل یا PDF) هرگز درخواست‌های دیگر کاربران را کند
نمی‌کند.

چون worker یک پردازش کاملاً جدا از FastAPI است، خودش یک Session مستقل
دیتابیس می‌سازد (SessionLocal) و نتیجه نهایی (فایل، به‌صورت base64) را
به‌عنوان خروجی task برمی‌گرداند. Celery خودش این خروجی را در Redis
(result backend) ذخیره می‌کند و روتر گزارشات بعداً آن را از آنجا می‌خواند.
"""
import io
import logging
import os
import time
import base64
import pandas as pd

from reportlab.lib.pagesizes import A4
from reportlab.lib import colors
from reportlab.platypus import SimpleDocTemplate, Table, TableStyle, Paragraph, Spacer
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import cm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
import arabic_reshaper
from bidi.algorithm import get_display

from sqlalchemy.orm import joinedload, selectinload

from celery.signals import after_setup_logger, after_setup_task_logger, before_task_publish, task_failure, task_postrun, task_prerun, worker_process_init

from app.core import observability, request_context
from app.celery_app import celery_app
from app.core.tenancy import set_system_scope, set_tenant
from app.database import SessionLocal
from app.models import Product, Order, Inventory
from app.services import notification_service
from app.services.order_service import STATUS_LABELS, expire_overdue_orders
from app.services.spreadsheet_safety import neutralize_workbook

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# راه‌اندازی فونت فارسی برای PDF (فقط یک‌بار در زمان import این ماژول)
# ---------------------------------------------------------------------------
_FONT_PATH = os.path.join(os.path.dirname(os.path.dirname(__file__)), "app", "assets", "fonts", "Vazirmatn-Regular.ttf")
if not os.path.exists(_FONT_PATH):
    _FONT_PATH = os.path.join(os.path.dirname(__file__), "assets", "fonts", "Vazirmatn-Regular.ttf")
pdfmetrics.registerFont(TTFont("Vazirmatn", _FONT_PATH))


def _rtl(text) -> str:
    """متن فارسی را برای نمایش صحیح (حروف به‌هم‌چسبیده + راست‌به‌چپ) در PDF آماده می‌کند."""
    if text is None:
        return ""
    reshaped = arabic_reshaper.reshape(str(text))
    return get_display(reshaped)


def _dataframe_to_base64_xlsx(df: pd.DataFrame, sheet_name: str) -> str:
    output = io.BytesIO()
    with pd.ExcelWriter(output, engine="openpyxl") as writer:
        df.to_excel(writer, index=False, sheet_name=sheet_name)
        neutralize_workbook(writer.book)
        worksheet = writer.sheets[sheet_name]
        for col in worksheet.columns:
            max_len = max((len(str(cell.value or "")) for cell in col), default=10)
            worksheet.column_dimensions[col[0].column_letter].width = max(max_len + 5, 12)
    output.seek(0)
    return base64.b64encode(output.read()).decode("utf-8")


class TaskContextError(RuntimeError):
    """وظیفه بدون سازمان معتبر اجرا نمی‌شود (دوباره هم تلاش نمی‌شود)."""


def _tenant_session(organization_id: int):
    """Session محدود به یک سازمان — گزارش هر سازمان فقط داده‌های خودش را دارد. سازمان از ورودی وظیفه دوباره سنجیده می‌شود."""
    from app.models import Organization
    if not isinstance(organization_id, int) or isinstance(organization_id, bool) or organization_id <= 0:
        raise TaskContextError("وظیفه بدون شناسه سازمان معتبر اجرا نمی‌شود.")
    db = SessionLocal()
    try:
        set_tenant(db, organization_id)
        organization = db.get(Organization, organization_id)
        if organization is None or organization.is_active is False:
            raise TaskContextError(f"سازمان {organization_id} برای اجرای وظیفه معتبر نیست.")
        observability.task_organization.set(organization_id)
    except Exception:
        db.close()
        raise
    return db


def _system_session():
    db = SessionLocal()
    set_system_scope(db)
    return db


@after_setup_logger.connect
@after_setup_task_logger.connect
def _format_task_logs(logger=None, **_):
    observability.format_celery_logger(logger)
    # خط موفقیت Celery خروجی وظیفه را هم چاپ می‌کند (مثلاً محتوای گزارش). خط «وظیفه تمام شد» جایش را می‌گیرد و خطاها می‌مانند.
    logging.getLogger("celery.app.trace").setLevel(logging.WARNING)


@worker_process_init.connect
def _fresh_connections(**_):
    """اتصال دیتابیس بین processهای fork شده مشترک نمی‌ماند."""
    from app.database import engine
    engine.dispose(close=False)


@before_task_publish.connect
def _copy_request_id(headers=None, **_):
    """شناسه درخواست همراه وظیفه می‌رود تا از API تا worker یک خط پیگیری باشد."""
    rid = request_context.request_id.get()
    if rid and headers is not None:
        headers["pasineh_request_id"] = rid


@task_prerun.connect
def _start_task_context(task_id=None, task=None, **_):
    observability.task_id.set(task_id)
    observability.task_started.set(time.perf_counter())
    request_context.request_id.set(task.request.get("pasineh_request_id") if task is not None else None)


@task_postrun.connect
def _end_task_context(task=None, state=None, **_):
    """پایان هر وظیفه یک خط لاگ با نام، مدت و نتیجه؛ ورودی و خروجی وظیفه در آن نیست."""
    started = observability.task_started.get()
    if started is not None:
        logger.info("وظیفه تمام شد", extra={"task_name": getattr(task, "name", None), "outcome": state,
                                            "duration_ms": round((time.perf_counter() - started) * 1000)})
    observability.task_started.set(None)
    observability.task_id.set(None)
    observability.task_organization.set(None)
    request_context.request_id.set(None)


@task_failure.connect
def _record_task_failure(sender=None, task_id=None, exception=None, **_):
    """هر وظیفه شکست‌خورده برای کارکنان پلتفرم دیده می‌شود؛ خطای ثبت نباید خطای اصلی را بپوشاند."""
    from app.services import outbox_service
    db = _system_session()
    try:
        outbox_service.record_failure(db, getattr(sender, "name", "unknown"), exception, task_id=task_id)
    except Exception:
        logger.exception("ثبت شکست وظیفه ناموفق بود")
    finally:
        db.close()


def _inventory_rows(db, warehouse_id=None):
    """(کالا، موجودی) برای گزارش‌ها؛ اگر warehouse_id داده شود فقط کالاها و موجودی همان انبار."""
    products = db.query(Product).options(selectinload(Product.inventories)).order_by(Product.id).all()
    rows = []
    for p in products:
        invs = p.inventories if warehouse_id is None else [i for i in p.inventories if i.warehouse_id == warehouse_id]
        if warehouse_id is not None and not invs:
            continue
        rows.append((p, sum(inv.quantity or 0 for inv in invs)))
    return rows


def _orders_with_relations(db):
    return db.query(Order).options(
        joinedload(Order.vehicle), joinedload(Order.customer), selectinload(Order.items),
    ).order_by(Order.id).all()


def _items_summary(order) -> str:
    return "، ".join(f"{item.product_name} ×{item.quantity}" for item in order.items) or "—"


def _destination(order) -> str:
    return " / ".join(part for part in (order.destination_province, order.destination_city) if part)


def _build_pdf_base64(title: str, headers: list, rows: list) -> str:
    """یک PDF فارسی (راست‌به‌چپ، با فونت Vazirmatn) از عنوان و جدول می‌سازد."""
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, topMargin=1.5 * cm, bottomMargin=1.5 * cm)

    title_style = ParagraphStyle(name="PersianTitle", fontName="Vazirmatn", fontSize=16, alignment=1, spaceAfter=14)
    elements = [Paragraph(_rtl(title), title_style), Spacer(1, 10)]

    table_data = [[_rtl(h) for h in headers]] + [[_rtl(c) for c in row] for row in rows]
    table = Table(table_data, repeatRows=1)
    table.setStyle(TableStyle([
        ("FONTNAME", (0, 0), (-1, -1), "Vazirmatn"),
        ("FONTSIZE", (0, 0), (-1, -1), 9),
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1f2937")),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
        ("GRID", (0, 0), (-1, -1), 0.5, colors.grey),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#f3f4f6")]),
        ("ALIGN", (0, 0), (-1, -1), "CENTER"),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))
    elements.append(table)

    doc.build(elements)
    buf.seek(0)
    return base64.b64encode(buf.read()).decode("utf-8")


# ---------------------------------------------------------------------------
# تسک‌های اکسل (از فاز ۲)
# ---------------------------------------------------------------------------

@celery_app.task(name="tasks.generate_inventory_excel")
def generate_inventory_excel_task(organization_id, warehouse_id=None):
    db = _tenant_session(organization_id)
    try:
        data = []
        for index, (p, stock) in enumerate(_inventory_rows(db, warehouse_id), start=1):
            data.append({
                "ردیف": index, "کد شناسه (SKU)": p.sku, "نام کالا": p.name,
                "موجودی فعلی": stock, "وزن واحد (کیلوگرم)": p.weight_kg, "قیمت واحد": p.price,
            })
        df = pd.DataFrame(data) if data else pd.DataFrame(
            columns=["ردیف", "کد شناسه (SKU)", "نام کالا", "موجودی فعلی", "وزن واحد (کیلوگرم)", "قیمت واحد"]
        )
        return {
            "organization_id": organization_id,
            "filename": "Inventory.xlsx",
            "content_type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content_b64": _dataframe_to_base64_xlsx(df, "موجودی انبار")
        }
    finally:
        db.close()


@celery_app.task(name="tasks.generate_orders_excel")
def generate_orders_excel_task(organization_id):
    db = _tenant_session(organization_id)
    try:
        data = []
        columns = ["ردیف", "کد پیگیری", "تاریخ ثبت", "مشتری", "موبایل", "اقلام", "تعداد کل", "وزن کل (کیلوگرم)",
                   "مبلغ کل", "استان / شهر مقصد", "نشانی", "وضعیت", "خودرو", "اولویت"]
        for index, o in enumerate(_orders_with_relations(db), start=1):
            data.append(dict(zip(columns, [
                index, o.tracking_code, o.created_at.strftime("%Y-%m-%d %H:%M") if o.created_at else "",
                o.customer.name if o.customer else (o.recipient_name or "—"), o.recipient_mobile or "",
                _items_summary(o), o.total_quantity, o.total_weight_kg, o.total_price, _destination(o),
                o.destination_address or "", STATUS_LABELS.get(o.status, o.status),
                o.vehicle.license_plate if o.vehicle else "—", "بله" if o.priority else "خیر",
            ], strict=False)))
        df = pd.DataFrame(data) if data else pd.DataFrame(columns=columns)
        return {
            "organization_id": organization_id,
            "filename": "Orders.xlsx",
            "content_type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content_b64": _dataframe_to_base64_xlsx(df, "سفارشات")
        }
    finally:
        db.close()


# ---------------------------------------------------------------------------
# تسک‌های PDF فارسی (جدید) — کاملاً سمت سرور و ناهمگام، با فونت Vazirmatn
# ---------------------------------------------------------------------------

@celery_app.task(name="tasks.generate_inventory_pdf")
def generate_inventory_pdf_task(organization_id, warehouse_id=None):
    db = _tenant_session(organization_id)
    try:
        rows = [[p.sku, p.name, stock, p.weight_kg, p.price] for p, stock in _inventory_rows(db, warehouse_id)]
        content_b64 = _build_pdf_base64(
            "گزارش موجودی انبار پسینه",
            ["SKU", "نام کالا", "موجودی", "وزن (کیلوگرم)", "قیمت"],
            rows
        )
        return {"organization_id": organization_id, "filename": "Inventory.pdf", "content_type": "application/pdf", "content_b64": content_b64}
    finally:
        db.close()


@celery_app.task(name="tasks.generate_orders_pdf")
def generate_orders_pdf_task(organization_id):
    db = _tenant_session(organization_id)
    try:
        rows = []
        for o in _orders_with_relations(db):
            rows.append([
                o.tracking_code, _items_summary(o), o.total_quantity, _destination(o),
                o.vehicle.license_plate if o.vehicle else "—", STATUS_LABELS.get(o.status, o.status),
            ])
        content_b64 = _build_pdf_base64(
            "گزارش سفارشات پسینه",
            ["کد پیگیری", "اقلام", "تعداد", "مقصد", "خودرو", "وضعیت"],
            rows
        )
        return {"organization_id": organization_id, "filename": "Orders.pdf", "content_type": "application/pdf", "content_b64": content_b64}
    finally:
        db.close()


# ---------------------------------------------------------------------------
# بررسی خودکار دوره‌ای موجودی رو‌به‌اتمام (Celery Beat — بدون نیاز به باز
# کردن دستی صفحه انبار). طبق زمان‌بندی celery_app.py هر ساعت اجرا می‌شود.
# ---------------------------------------------------------------------------

@celery_app.task(name="tasks.check_low_stock")
def check_low_stock_task():
    """
    هر ردیف موجودی (هر کالا در هر انبار) جداگانه با حد آستانه خودش سنجیده
    می‌شود. کالایی که کاملاً تمام شده (موجودی ۰) هم اعلان می‌گیرد.
    این تسک سیستمی است و برای همه سازمان‌ها اجرا می‌شود؛ هر اعلان به سازمان
    همان ردیف موجودی تعلق می‌گیرد.
    """
    db = _system_session()
    created_count = 0
    try:
        inventories = db.query(Inventory).options(
            joinedload(Inventory.product), joinedload(Inventory.warehouse)
        ).all()
        for inv in inventories:
            # فقط کالایی که قبلاً بالای حد آستانه بوده و حالا به آن رسیده (نه کالایی که از اول کم بوده)؛
            # هر دور کمبود یک‌بار (low_alerted) — معمولاً همان لحظه خروج کالا در دفتر گردش اعلان ساخته شده است
            if notification_service.low_stock(db, inv):
                created_count += 1
        notification_service.purge_old(db)
        db.commit()
        return {"checked_inventories": len(inventories), "notifications_created": created_count}
    finally:
        db.close()


# ---------------------------------------------------------------------------
# انقضای خودکار سفارش‌هایی که بازه تحویلشان گذشته (Celery Beat، هر ساعت)
# ---------------------------------------------------------------------------

@celery_app.task(name="tasks.expire_overdue_orders")
def expire_overdue_orders_task():
    """سیستمی و برای همه سازمان‌ها: موجودی برمی‌گردد، خودرو آزاد و تاریخچه ثبت می‌شود."""
    db = _system_session()
    try:
        return {"expired_orders": expire_overdue_orders(db)}
    finally:
        db.close()


@celery_app.task(name="tasks.refresh_current_prices")
def refresh_current_prices_task():
    """قیمت‌های تاریخ‌داری که امروز شروع می‌شوند در قیمت فعلی کالاها (کش) قرار گیرند — همه سازمان‌ها."""
    from app.services import catalog_service
    db = _system_session()
    try:
        return {"updated_products": catalog_service.refresh_all_cached_prices(db)}
    finally:
        db.close()


@celery_app.task(name="tasks.recalculate_reorder_points")
def recalculate_reorder_points_task():
    """هر شب: نقطه سفارش اقلام «خودکار» از تقاضای تازه دوباره محاسبه می‌شود — هر سازمان با Session جدای خودش."""
    from app.models import Organization
    from app.services import replenishment_service
    db = _system_session()
    try:
        org_ids = [o.id for o in db.query(Organization.id).filter(Organization.is_active.is_(True)).all()]
    finally:
        db.close()
    total = 0
    for org_id in org_ids:
        db = _tenant_session(org_id)
        try:
            total += replenishment_service.recalculate(db, org_id)
            db.commit()
        except Exception:
            db.rollback()
            logger.exception("محاسبه نقطه سفارش سازمان %s ناموفق بود", org_id)
        finally:
            db.close()
    return {"organizations": len(org_ids), "inventories": total}


def _each_organization(work, label: str, task_name: str) -> dict:
    from app.models import Organization
    db = _system_session()
    try:
        org_ids = [o.id for o in db.query(Organization.id).filter(Organization.is_active.is_(True)).all()]
    finally:
        db.close()
    done = 0
    for org_id in org_ids:
        db = _tenant_session(org_id)
        try:
            work(db)
            done += 1
        except Exception as error:
            db.rollback()
            logger.exception("%s سازمان %s ناموفق بود", label, org_id)
            _record_organization_failure(task_name, error, org_id)
        finally:
            db.close()
    return {"organizations": done}


def _record_organization_failure(task_name: str, error: Exception, organization_id: int) -> None:
    """شکست یک سازمان بقیه را متوقف نمی‌کند، ولی باید دیده شود."""
    from app.services import outbox_service
    db = _system_session()
    try:
        outbox_service.record_failure(db, task_name, error, organization_id=organization_id)
    except Exception:
        logger.exception("ثبت شکست وظیفه ناموفق بود")
    finally:
        db.close()


@celery_app.task(name="tasks.check_replenishment_rules")
def check_replenishment_rules_task():
    """هر ساعت (پشتیبان بررسی پس از هر برداشت): محل‌های برداشت زیر حداقل وظیفه تأمین مجدد می‌گیرند."""
    from app.models import ReplenishmentRule
    from app.services import replenishment_rule_service

    def work(db):
        ids = {lid for (lid,) in db.query(ReplenishmentRule.location_id).filter(ReplenishmentRule.is_active.is_(True)).all()}
        replenishment_rule_service.check(db, None, ids)
        db.commit()
    return _each_organization(work, "تأمین مجدد", "tasks.check_replenishment_rules")


@celery_app.task(name="tasks.detect_exceptions")
def detect_exceptions_task():
    """هر ۱۵ دقیقه: استثناهای تازه ثبت و موردهایی که دیگر صادق نیستند بسته می‌شوند."""
    from app.services import exception_service
    from app.core.tenancy import current_tenant

    return _each_organization(lambda db: exception_service.detect(db, current_tenant(db)), "تشخیص استثنا", "tasks.detect_exceptions")


@celery_app.task(name="tasks.reconcile_stock")
def reconcile_stock_task():
    """هر ساعت: دفتر گردش، مانده، رزرو و موجودی در راه تطبیق می‌شوند. فقط گزارش می‌دهد و هرگز داده را اصلاح نمی‌کند."""
    from app.services import exception_service
    from app.core.tenancy import current_tenant

    return _each_organization(lambda db: exception_service.detect(db, current_tenant(db), reconcile=True), "تطبیق موجودی", "tasks.reconcile_stock")


@celery_app.task(name="tasks.monitor_queue", ignore_result=True)
def monitor_queue_task():
    from app.core import operations_monitor
    operations_monitor.mark_queue_heartbeat()


@celery_app.task(name="tasks.publish_messages", soft_time_limit=240, time_limit=280, ignore_result=True)
def publish_messages_task():
    """هر ۱۵ ثانیه: پیام‌های موعدرسیده ارسال می‌شوند؛ Lease مانع برداشتن هم‌زمان یک پیام است."""
    from app.services import outbox_service
    db = _system_session()
    try:
        return outbox_service.publish_due(db)
    finally:
        db.close()


@celery_app.task(name="tasks.export_tenant", soft_time_limit=1200, time_limit=1260)
def export_tenant_task(export_id: int):
    from app.services import platform_service
    db = _system_session()
    try:
        return platform_service.build_export(db, export_id)
    finally:
        db.close()


@celery_app.task(name="tasks.erase_deprovisioned", soft_time_limit=1200, time_limit=1260)
def erase_deprovisioned_task():
    """هر روز: سازمان‌هایی که مهلت خروجشان گذشته پاک‌سازی می‌شوند."""
    from app.services import platform_service
    db = _system_session()
    try:
        return {"erased": platform_service.erase_due(db)}
    finally:
        db.close()


@celery_app.task(name="tasks.purge_operations_records")
def purge_operations_records_task():
    """هر روز: سوابق قدیمی پاک می‌شوند، خروجی‌هایی که lease اجرایشان گذشته ناموفق ثبت می‌شوند و فایل خروجی بی‌صاحب می‌رود."""
    from app.services import outbox_service, platform_service
    db = _system_session()
    try:
        result = outbox_service.purge_old(db)
        result["stale_exports"] = platform_service.fail_stale_exports(db)
        result["export_files_removed"] = platform_service.clean_export_files(db)
        return result
    finally:
        db.close()


@celery_app.task(name="tasks.purge_driver_identity_documents")
def purge_driver_identity_documents_task():
    from app.services import driver_document_service
    with _system_session() as db:
        return driver_document_service.purge_expired(db)


@celery_app.task(name="tasks.classify_abc")
def classify_abc_task():
    """هر هفته: طبقه‌بندی ABC کالاها از ارزش مصرف یک سال اخیر (مبنای دوره شمارش)."""
    from app.services import replenishment_rule_service
    return _each_organization(lambda db: replenishment_rule_service.classify(db, None), "طبقه‌بندی ABC", "tasks.classify_abc")


# ---------------------------------------------------------------------------
# گزارش با برند سازمان (مرحله ۱۴): موجودی، سفارش‌ها، دفتر گردش، مالی حمل‌ونقل — اکسل یا PDF
# ---------------------------------------------------------------------------
XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def build_report_file(db, organization_id: int, user, report: str, fmt: str, params: dict) -> dict:
    """هم در Celery و هم در تست‌ها استفاده می‌شود."""
    from datetime import date as _date
    from app.services import report_builder, report_data
    report_data.check_access(user, report, db)
    clean = {k: (_date.fromisoformat(v) if k.startswith("date_") and isinstance(v, str) else v) for k, v in (params or {}).items() if v not in (None, "")}
    rep = report_data.BUILDERS[report](db, user, **clean)
    org = report_data.organization(db, organization_id)
    now = report_data.now_local()
    branding = report_builder.Branding.of(org, user)
    stamp = report_builder.jalali(now).replace("/", "-")
    if fmt == "pdf":
        content, ext, ctype = report_builder.to_pdf(rep, branding, now), "pdf", "application/pdf"
    elif fmt == "csv":
        content, ext, ctype = report_builder.to_csv(rep, branding, now), "csv", "text/csv; charset=utf-8"
    else:
        content, ext, ctype = report_builder.to_excel(rep, branding, now), "xlsx", XLSX_TYPE
    return {"organization_id": organization_id, "scope": report_data.result_scope(user),
            "filename": f"{rep.filename}_{stamp}.{ext}", "content_type": ctype,
            "content_b64": base64.b64encode(content).decode("utf-8")}


@celery_app.task(name="tasks.generate_report")
def generate_report_task(organization_id, user_id, report, fmt, params=None):
    from app.models import User
    db = _tenant_session(organization_id)
    try:
        user = db.get(User, user_id)
        if user is None or not user.is_active or user.organization_id != organization_id:
            raise TaskContextError("سازنده گزارش عضو این سازمان نیست.")
        return build_report_file(db, organization_id, user, report, fmt, params or {})
    finally:
        db.close()


# ---------------------------------------------------------------------------
# فقط برای پیام‌هایی که پیش از به‌روزرسانی در صف Redis مانده‌اند؛ ارسال تازه از outbound_messages است.
# ---------------------------------------------------------------------------
@celery_app.task(name="tasks.send_sms", autoretry_for=(Exception,), retry_backoff=30, retry_backoff_max=600, max_retries=3)
def send_sms_task(mobile: str, text: str):
    from app.services import messaging
    return messaging.deliver_sms(mobile, text)


@celery_app.task(name="tasks.send_email", autoretry_for=(Exception,), retry_backoff=30, retry_backoff_max=600, max_retries=3)
def send_email_task(to: str, subject: str, text: str):
    from app.services import messaging
    return messaging.deliver_email(to, subject, text)


@celery_app.task(name="tasks.reset_demo", soft_time_limit=900, time_limit=960)
def reset_demo_task():
    """نسخه نمایشی خصوصی هر ۳۰ دقیقه از روی قالب از نو ساخته می‌شود (تا DEMO_ACCESS_TOKEN تنظیم نشود، کاری نمی‌کند)."""
    from app import demo_db
    from app.core import demo
    if not demo.enabled():
        return {"demo": "disabled"}
    demo_db.reset()
    return {"demo": "reset"}
