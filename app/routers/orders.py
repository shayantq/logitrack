from typing import Annotated, Literal, Optional

from fastapi import APIRouter, Depends, Form, HTTPException, Path, Query, UploadFile
from fastapi.responses import FileResponse
from starlette import status

from app.database import db_dependency
from app.dependencies import IdempotencyKey, require_role, user_dependency
from app.models import ACTIVE_ORDER_STATUSES, Order, RoleEnum, Vehicle
from app.schemas.order import (
    DeliveryEvidenceOut, DeliveryOutcomeRequest,
    DeliveryAttemptOut, OrderAssignRequest, OrderDetailResponse, OrderRequest, OrderResponse, OrderStatusRequest,
    ResolveFailureRequest,
)
from app.schemas.order_query import OrderListQuery, OrderPage
from app.schemas.action_center import BulkIn, BulkOut, OrderTimelineOut, PriorityIn
from app.services import bulk_service, delivery_service, order_access, order_service, order_timeline_service
from app.services.exceptions import DomainError

router = APIRouter(
    prefix='/orders',
    tags=['🛒 مدیریت و تخصیص سفارشات']
)


@router.get('/stats/summary', summary="📊 دریافت آمار واقعی برای داشبورد")
def get_dashboard_stats(
    db: db_dependency,
    user=Depends(require_role([RoleEnum.ORG_ADMIN, RoleEnum.WAREHOUSE_MANAGER]))
):
    orders = order_access.orders(db, user)
    active = orders.filter(Order.status.in_(ACTIVE_ORDER_STATUSES))
    total_orders = orders.count()
    active_orders = active.count()
    available_vehicles = db.query(Vehicle).filter(Vehicle.status == 'available').count()
    # خودروهایی که الان سفارش فعال دارند (از مرحله ۷ وضعیت «مشغول» تنظیم نمی‌شود)
    busy_vehicles = active.with_entities(Order.vehicle_id).filter(Order.vehicle_id.is_not(None)).distinct().count()
    recent_orders = orders.order_by(Order.id.desc()).limit(5).all()

    return {
        "metrics": {
            "total_orders": total_orders,
            "active_orders": active_orders,
            "available_vehicles": available_vehicles,
            "busy_vehicles": busy_vehicles
        },
        "recent_orders": [OrderResponse.model_validate(o).model_dump(mode="json") for o in recent_orders]
    }


@router.get('/', status_code=status.HTTP_200_OK, response_model=list[OrderResponse], summary="📋 دریافت لیست فیلتر شده سفارشات")
def get_all_orders(db: db_dependency, user: user_dependency, query: Annotated[OrderListQuery, Query()]):
    return order_service.list_orders(db, user, **query.model_dump())


@router.get('/page', response_model=OrderPage, summary="فهرست صفحه‌بندی‌شده سفارش‌ها با شمارش دقیق")
def get_order_page(db: db_dependency, user: user_dependency, query: Annotated[OrderListQuery, Query()]):
    params = query.model_dump()
    filters = {key: value for key, value in params.items() if key not in {"skip", "limit", "sort", "direction"}}
    return OrderPage(
        items=order_service.list_orders(db, user, **params),
        total=order_service.count_orders(db, user, **filters),
        skip=query.skip, limit=query.limit,
    )


@router.post('/bulk', response_model=BulkOut, summary="🧺 عملیات گروهی (پیش‌نمایش با dry_run، سپس اجرا سطر به سطر)")
def bulk(data: BulkIn, db: db_dependency, user: user_dependency):
    """**عملیات:** `assign` (تخصیص خودرو؛ params.vehicle_id اختیاری = خودکار) و `priority` (params.priority؛ فقط ادمین)."""
    try:
        return bulk_service.orders(db, user, data.action, data.ids, data.params, data.dry_run)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.get('/{order_id}/timeline', response_model=OrderTimelineOut, summary="🕒 خط زمانی یکپارچه سفارش (انبار، ناوگان، مالی، پشتیبانی)")
def timeline(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0)):
    try:
        return order_timeline_service.timeline(db, user, order_id)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.put('/{order_id}/priority', response_model=OrderDetailResponse, summary="⚡ فوری یا عادی کردن سفارش فعال (فقط ادمین)")
def set_priority(data: PriorityIn, db: db_dependency, user: user_dependency, order_id: int = Path(gt=0)):
    try:
        return OrderDetailResponse.from_order(order_service.set_priority(db, user, order_id, data.priority))
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.get('/{order_id}', status_code=status.HTTP_200_OK, response_model=OrderDetailResponse, summary="🔍 جزئیات کامل سفارش + تاریخچه وضعیت")
def get_order_by_id(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0)):
    """
    **سطح دسترسی:** ادمین سازمان، مدیر انبار مبدأ یا رانندهٔ خودروی سفارش در محدوده مجاز.
    """
    try:
        return OrderDetailResponse.from_order(order_service.get_order(db, user, order_id))
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.post('/', status_code=status.HTTP_201_CREATED, response_model=OrderDetailResponse, summary="⚡ ثبت سفارش چندقلمی + تخصیص هوشمند ناوگان")
def add_order(db: db_dependency, user: user_dependency, order_request: OrderRequest, idempotency_key: IdempotencyKey = None):
    try:
        return OrderDetailResponse.from_order(order_service.create_order(db, user, order_request, idempotency_key))
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.put('/{order_id}/assign', status_code=status.HTTP_200_OK, response_model=OrderDetailResponse, summary="🚚 تخصیص خودرو به سفارش «در انتظار تخصیص»")
def assign_vehicle(db: db_dependency, user: user_dependency, request: OrderAssignRequest, order_id: int = Path(gt=0)):
    """بدون vehicle_id: انتخاب خودکار بر اساس شهر مقصد و ظرفیت."""
    try:
        return OrderDetailResponse.from_order(order_service.assign_vehicle(db, user, order_id, request))
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.put('/{order_id}/status', status_code=status.HTTP_200_OK, response_model=OrderDetailResponse, summary="🛠️ تغییر وضعیت مرسوله")
def update_order_status(db: db_dependency, user: user_dependency, status_request: OrderStatusRequest, order_id: int = Path(gt=0)):
    try:
        return OrderDetailResponse.from_order(order_service.update_order_status(db, user, order_id, status_request))
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.post('/{order_id}/resolve-failure', response_model=OrderDetailResponse, summary="🧭 تعیین تکلیف تحویل ناموفق")
def resolve_failure(data: ResolveFailureRequest, db: db_dependency, user: user_dependency, order_id: int = Path(gt=0)):
    """**سطح دسترسی:** ادمین سازمان همه گزینه‌ها؛ مدیر انبار مبدأ فقط «برگشت به انبار». موجودی فقط با «برگشت به انبار» برمی‌گردد."""
    try:
        return OrderDetailResponse.from_order(order_service.resolve_failure(db, user, order_id, data))
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.post('/{order_id}/delivery-outcome', response_model=DeliveryAttemptOut, summary="ثبت نتیجهٔ تحویل راننده با امکان ارسال دوباره")
def record_delivery_outcome(data: DeliveryOutcomeRequest, db: db_dependency, user: user_dependency,
                            idempotency_key: IdempotencyKey, order_id: int = Path(gt=0)):
    try:
        attempt = order_service.record_delivery_outcome(db, user, order_id, data, idempotency_key)
        return delivery_service.serialize(db, attempt)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.post('/{order_id}/re-reserve', response_model=OrderDetailResponse, summary="🔒 رزرو دوباره سفارش نگه‌داشته‌شده در بازرسی")
def re_reserve(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0)):
    try:
        return OrderDetailResponse.from_order(order_service.re_reserve(db, user, order_id))
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.get('/{order_id}/attempts', response_model=list[DeliveryAttemptOut], summary="🚪 تلاش‌های تحویل سفارش و مدرک هر کدام")
def delivery_attempts(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0)):
    try:
        return delivery_service.attempts(db, user, order_id)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.post('/{order_id}/attempts/{attempt_no}/photo', response_model=DeliveryAttemptOut, summary="📷 ثبت مدرک تحویل (تا ۵ مگابایت؛ هر آپلود مستقل می‌ماند)")
async def upload_attempt_photo(file: UploadFile, db: db_dependency, user: user_dependency, order_id: int = Path(gt=0),
                               attempt_no: int = Path(gt=0), photo_type: Literal["delivery", "damage", "door", "other"] = Query("delivery"),
                               delivery_method: Literal["handed_to_recipient", "left_at_door", "other"] = Form(description="روش تحویل؛ هویت گیرنده را تأیید نمی‌کند"),
                               method_note: Optional[str] = Form(None, max_length=300, description="فقط برای روش «سایر» و اجباری"),
                               idempotency_key: IdempotencyKey = None):
    data = await file.read(delivery_service.MAX_PHOTO_BYTES + 1)
    try:
        return delivery_service.save_photo(db, user, order_id, attempt_no, data, photo_type, delivery_method, method_note,
                                           idempotency_key=idempotency_key)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.get('/{order_id}/attempts/{attempt_no}/evidence', response_model=list[DeliveryEvidenceOut], summary="📎 مدرک‌های یک تلاش تحویل")
def attempt_evidence(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0), attempt_no: int = Path(gt=0)):
    try:
        return delivery_service.evidence_list(db, user, order_id, attempt_no)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.get('/{order_id}/attempts/{attempt_no}/evidence/{evidence_id}/file', summary="📷 فایل یک مدرک (ثبت در گزارش فعالیت)")
def attempt_evidence_file(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0), attempt_no: int = Path(gt=0), evidence_id: int = Path(gt=0)):
    try:
        path, media_type = delivery_service.evidence_file(db, user, order_id, attempt_no, evidence_id)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)
    return FileResponse(path, media_type=media_type, headers={"Cache-Control": "no-store"})


@router.get('/{order_id}/attempts/{attempt_no}/photo', summary="📷 مشاهده عکس مدرک تحویل (ثبت در گزارش فعالیت)")
def attempt_photo(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0), attempt_no: int = Path(gt=0)):
    try:
        path, media_type = delivery_service.photo_file(db, user, order_id, attempt_no)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)
    return FileResponse(path, media_type=media_type, headers={"Cache-Control": "no-store"})


@router.delete('/{order_id}', status_code=status.HTTP_204_NO_CONTENT, summary="❌ حذف کامل سفارش")
def delete_order(db: db_dependency, user: user_dependency, order_id: int = Path(gt=0)):
    try:
        order_service.delete_order(db, user, order_id)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)
