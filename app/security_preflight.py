"""
بررسی امنیتی پیش از اجرای نسخه جدید روی سرور اصلی — فقط «قبول/رد» هر بررسی چاپ می‌شود، هرگز مقدارها.

    docker compose run --rm --no-deps web python -m app.security_preflight

اگر حتی یک بررسی رد شد، کد خروج ۱ است و نباید APP_ENV=production را فعال کرد.
"""
import os
import sys
from argparse import ArgumentParser

from app.core.security import insecure_settings, is_production


def _runtime_role_state() -> tuple[str, bool]:
    """آیا برنامه با نقش محدود (app/db_roles.py) وصل است یا هنوز با کاربر مدیر؟ (اگر دیتابیس در دسترس باشد)"""
    try:
        from sqlalchemy import text
        from app.database import engine
        with engine.connect() as conn:
            name, can_manage = conn.execute(text("""
                SELECT rolname, rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication
                    OR has_database_privilege(rolname, current_database(), 'CREATE')
                    OR has_schema_privilege(rolname, 'public', 'CREATE')
                    OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = role.oid)
                    OR EXISTS (
                        SELECT 1 FROM pg_class AS relation JOIN pg_namespace AS schema ON schema.oid = relnamespace
                        WHERE schema.nspname = 'public' AND relowner = role.oid
                    )
                FROM pg_roles AS role WHERE rolname = current_user
            """)).one()
        return (f"{name} — دارای امتیاز مدیریتی" if can_manage else f"{name} — محدود", not can_manage)
    except Exception:
        return "نامعلوم (دیتابیس در دسترس نیست)", False


def main() -> int:
    parser = ArgumentParser()
    parser.add_argument("--release", action="store_true")
    args = parser.parse_args()
    checks = insecure_settings()
    role, limited = _runtime_role_state()
    if args.release:
        checks.extend([
            ("برنامه در حالت production است", is_production()),
            ("نقش دیتابیس برنامه محدود است", limited and not os.getenv("MIGRATION_DATABASE_URL")),
            ("پردازش برنامه با کاربر عادی کانتینر اجرا می‌شود", os.geteuid() != 0),
        ])
    for name, ok in checks:
        print(f"{'PASS' if ok else 'FAIL'}  {name}")
    print(f"INFO  APP_ENV=production {'فعال است' if is_production() else 'هنوز فعال نیست'}")
    print(f"INFO  نقش دیتابیس برنامه: {role}")
    failed = sum(not ok for _, ok in checks)
    print("نتیجه: همه بررسی‌ها قبول شد." if not failed else f"نتیجه: {failed} بررسی رد شد.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
