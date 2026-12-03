from datetime import date

from typing import Annotated

from fastapi import APIRouter, Cookie, Depends, HTTPException, Path, Query, Request, Response
from starlette import status
from app.database import db_dependency
from app.dependencies import current_user_dependency, require_role, user_dependency
from app.models import RoleEnum
from app.schemas.user import (
    ActivityItem, AuditLogPage, MeResponse, PasswordResetResponse, TokenResponse, TourStateIn, UpdateUserRequest,
    UserDetailResponse, UserResponse, UserUpdateRequest,
)
from app.services import audit_service, gs1_service, permission_service, session_service, user_service, platform_service
from app.services.exceptions import DomainError

router = APIRouter(
    prefix='/users',
    tags=['👥 مدیریت کاربران سیستم']
)
org_admin = require_role([RoleEnum.ORG_ADMIN])


def _call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except DomainError as e:
        raise HTTPException(status_code=e.status_code, detail=e.message)


@router.get('/me', status_code=status.HTTP_200_OK, response_model=MeResponse, summary="👤 دریافت اطلاعات کاربر لاگین‌شده")
def get_current_user_info(db: db_dependency, user: current_user_dependency):
    data = MeResponse.model_validate(user, from_attributes=True)
    data.permissions = permission_service.mine(db, user)
    data.plan_modules = platform_service.modules_of(user.organization) if user.organization_id else []
    if data.organization is not None:
        data.organization.suspended = user.organization.suspended_at is not None
    data.is_demo = bool(db.info.get("demo"))
    if not data.is_demo:
        data.gs1_sample_notice = gs1_service.pending_sample_notice(user)
    data.mfa_enabled = user.totp_enabled_at is not None
    data.mfa_setup_required = user_service.mfa_required(user) and not data.mfa_enabled
    return data


@router.post('/me/gs1-sample/acknowledge', status_code=status.HTTP_204_NO_CONTENT,
             summary="تأیید مشاهدهٔ کد آزمایشی GS1 سازمان")
def acknowledge_gs1_sample(db: db_dependency, user: user_dependency):
    _call(gs1_service.acknowledge_sample_notice, db, user)


@router.put('/me/tours/{tour_id}', response_model=dict[str, str], summary="🧭 ثبت دیده/رد شدن یک راهنمای تعاملی (دیگر خودکار باز نمی‌شود)")
def set_tour_state(data: TourStateIn, db: db_dependency, user: current_user_dependency,
                   tour_id: str = Path(pattern=r"^[a-z0-9_-]{1,40}$")):
    return _call(user_service.set_tour_state, db, user, tour_id, data.state)


@router.delete('/me/tours', response_model=dict[str, str], summary="🧭 شروع دوباره همه راهنماها (بار بعد دوباره خودکار باز می‌شوند)")
def reset_tours(db: db_dependency, user: current_user_dependency):
    return _call(user_service.set_tour_state, db, user, None, None)


@router.put('/me/password', response_model=TokenResponse, summary="🔑 تغییر رمز عبور خودم (نشست‌های دیگر بسته می‌شوند؛ توکن تازه برمی‌گردد)")
def change_my_password(data: UpdateUserRequest, db: db_dependency, user: current_user_dependency, request: Request,
                       response: Response, refresh_token: Annotated[str | None, Cookie(alias=session_service.COOKIE_NAME)] = None):
    remember = getattr(request.state, "session_remember", None)
    if remember is None:
        remember = session_service.remembered(db, refresh_token)
    token_version = _call(user_service.change_own_password, db, user, data.old_password, data.new_password)
    # نشست‌های قبلی (همه دستگاه‌ها) با token_version باطل شده‌اند؛ همین مرورگر نشست تازه می‌گیرد
    issued = session_service.start(db, user, remember, token_version)
    session_service.set_cookie(request, response, issued)
    return session_service.access_payload(issued)


@router.get('/', status_code=status.HTTP_200_OK, response_model=list[UserResponse], summary="📋 دریافت لیست تمامی کاربران سیستم")
def get_all_users(db: db_dependency, user: user_dependency):
    """
    **سطح دسترسی:** فقط نقش **ادمین (Admin)**.
    """
    return _call(user_service.list_users, db, user)


@router.get('/activity-log', response_model=AuditLogPage,
            summary="🕵️ گزارش فعالیت سازمان — کی، کِی، چه و چرا (مجوز «مشاهده گزارش فعالیت»)")
def activity_log(db: db_dependency, user: user_dependency, actor_id: int | None = Query(None, gt=0),
                 category: str | None = None, q: str | None = Query(None, max_length=100),
                 date_from: date | None = None, date_to: date | None = None,
                 action: str | None = Query(None, max_length=48), target_type: str | None = Query(None, max_length=32),
                 target_id: int | None = Query(None, gt=0),
                 limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0)):
    return _call(audit_service.list_logs, db, user, actor_id=actor_id, category=category, q=q,
                 date_from=date_from, date_to=date_to, limit=limit, offset=offset,
                 action=action, target_type=target_type, target_id=target_id)


@router.get('/{user_id}', response_model=UserDetailResponse, summary="👤 جزئیات و آمار یک کاربر (ادمین سازمان)")
def user_detail(db: db_dependency, user=Depends(org_admin), user_id: int = Path(gt=0)):
    return _call(user_service.user_detail, db, user, user_id)


@router.get('/{user_id}/activity', response_model=list[ActivityItem], summary="🕓 خط زمانی فعالیت یک کاربر")
def user_activity(db: db_dependency, user=Depends(org_admin), user_id: int = Path(gt=0), limit: int = Query(60, ge=1, le=200)):
    return _call(audit_service.user_activity, db, user, user_id, limit)


@router.put('/{user_id}', response_model=UserResponse, summary="✏️ ویرایش کاربر (نام، ایمیل، موبایل، نقش، انبار، شهر)")
def update_user(data: UserUpdateRequest, db: db_dependency, user=Depends(org_admin), user_id: int = Path(gt=0)):
    return _call(user_service.update_user, db, user, user_id, data.model_dump(exclude_unset=True))


@router.post('/{user_id}/deactivate', response_model=UserResponse, summary="⛔ غیرفعال‌سازی حساب (خروج فوری از همه دستگاه‌ها)")
def deactivate_user(db: db_dependency, user=Depends(org_admin), user_id: int = Path(gt=0)):
    return _call(user_service.set_active, db, user, user_id, False)


@router.post('/{user_id}/activate', response_model=UserResponse, summary="✅ فعال‌سازی دوباره حساب")
def activate_user(db: db_dependency, user=Depends(org_admin), user_id: int = Path(gt=0)):
    return _call(user_service.set_active, db, user, user_id, True)


@router.post('/{user_id}/reset-password', response_model=PasswordResetResponse, summary="🔑 بازنشانی رمز با رمز موقت (یک‌بار نمایش)")
def reset_password(db: db_dependency, user=Depends(org_admin), user_id: int = Path(gt=0)):
    target, password = _call(user_service.reset_password, db, user, user_id)
    return {"user": target, "temporary_password": password}


@router.post('/{user_id}/unlock', response_model=UserResponse, summary="🔓 برداشتن قفل ورود پس از تلاش‌های ناموفق")
def unlock_user(db: db_dependency, user=Depends(org_admin), user_id: int = Path(gt=0)):
    return _call(user_service.unlock, db, user, user_id)


@router.delete('/{user_id}', status_code=status.HTTP_204_NO_CONTENT, summary="🗑️ حذف کاربر بدون سابقه (کاربر دارای سابقه غیرفعال می‌شود)")
def delete_user(db: db_dependency, user: user_dependency, user_id: int = Path(gt=0)):
    _call(user_service.delete_user, db, user, user_id)
