"""
ساخت حساب ادمین پلتفرم پسینه (کارکنان پلتفرم سازمان ندارند و از پنل
/platform سازمان‌ها را می‌سازند و مدیریت می‌کنند).

نحوه اجرا (داخل کانتینر داکر):
    docker compose exec web python create_admin.py <username> <password> [email]

بدون آرگومان، نام کاربری superadmin و یک رمز تصادفی ساخته و چاپ می‌شود.
"""
import secrets
import sys
from argparse import ArgumentParser

from sqlalchemy.exc import SQLAlchemyError

from app.core.security import bcrypt_context, enforce_production_settings
from app.core.tenancy import SKIP_TENANT_FILTER, set_system_scope
from app.database import SessionLocal
from app.models import AuditLog, User, RoleEnum
from app.services import audit_service


def create_platform_admin(username: str, password: str, email: str | None = None, *, incident: str | None = None) -> bool:
    with SessionLocal() as db:
        set_system_scope(db)
        existing = db.query(User).filter(User.username == username).execution_options(**SKIP_TENANT_FILTER).first()
        if existing:
            print(f"👤 کاربر «{username}» از قبل وجود دارد (نقش: {existing.role.value}).")
            return False

        user = User(
            username=username,
            email=email or f"{username}@pasineh.local",
            full_name="ادمین اضطراری پلتفرم" if incident else "ادمین پلتفرم",
            role=RoleEnum.PLATFORM_ADMIN,
            organization_id=None,
            hashed_password=bcrypt_context.hash(password),
        )
        db.add(user)
        if incident:
            db.flush()
            audit_service.log(db, None, "auth.break_glass_created", "حساب اضطراری پلتفرم ساخته شد",
                              target=user, target_label=username, reason=incident)
        db.commit()
    print("✅ ادمین پلتفرم ساخته شد.")
    print(f"   نام کاربری: {username}")
    print(f"   رمز عبور:   {password}")
    return True


def retire_break_glass(username: str, incident: str) -> bool:
    with SessionLocal() as db:
        set_system_scope(db)
        created_for_recovery = db.query(AuditLog.id).filter(
            AuditLog.action == "auth.break_glass_created", AuditLog.target_type == "user", AuditLog.target_id == User.id,
        ).exists()
        user = db.query(User).filter(User.username == username, User.role == RoleEnum.PLATFORM_ADMIN,
                                     User.organization_id.is_(None), created_for_recovery).with_for_update().first()
        if user is None:
            print("حساب اضطراری با این نام پیدا نشد.")
            return False
        if user.is_active:
            user.is_active = False
            user.token_version += 1
            user.totp_secret, user.totp_enabled_at, user.totp_last_step = None, None, None
            audit_service.log(db, None, "auth.break_glass_retired", "حساب اضطراری پلتفرم غیرفعال شد",
                              target=user, target_label=username, reason=incident)
            db.commit()
    print(f"حساب اضطراری «{username}» غیرفعال است.")
    return True


def main() -> int:
    parser = ArgumentParser(description="مدیریت حساب اولیه و حساب اضطراری ادمین پلتفرم")
    parser.add_argument("username", nargs="?")
    parser.add_argument("password", nargs="?")
    parser.add_argument("email", nargs="?")
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--break-glass", action="store_true", help="ساخت حساب موقت با نام و رمز تصادفی")
    options.add_argument("--retire-break-glass", metavar="USERNAME", help="غیرفعال‌سازی حساب اضطراری و بستن نشست‌های آن")
    parser.add_argument("--incident", help="شناسهٔ رخداد و نام مسئول عملیات")
    args = parser.parse_args()
    incident = (args.incident or "").strip()

    if args.break_glass or args.retire_break_glass:
        if args.username or not incident:
            parser.error("برای عملیات اضطراری فقط گزینهٔ مربوط و --incident را وارد کنید.")
    elif args.incident is not None:
        parser.error("--incident فقط برای عملیات اضطراری است.")

    enforce_production_settings()
    if args.retire_break_glass:
        return 0 if retire_break_glass(args.retire_break_glass, incident) else 1
    if args.break_glass:
        return 0 if create_platform_admin(f"breakglass-{secrets.token_hex(6)}", secrets.token_urlsafe(24), incident=incident) else 1
    create_platform_admin(args.username or "superadmin", args.password or secrets.token_urlsafe(12), args.email)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SQLAlchemyError:
        print("عملیات حساب ادمین در دیتابیس انجام نشد.", file=sys.stderr)
        raise SystemExit(1) from None
