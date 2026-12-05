"""
نقش محدود دیتابیس برای اجرای برنامه (اصل حداقل دسترسی).

برنامه و Celery با نقش APP_DB_USER (پیش‌فرض pasineh_app) وصل می‌شوند که فقط خواندن/نوشتن ردیف‌ها را دارد:
نه ساخت/حذف/تغییر جدول، نه ساخت نقش یا دیتابیس، نه دور زدن RLS، نه غیرفعال‌کردن triggerهای دفتر گردش.
در Compose محدود، فقط سرویس مهاجرت MIGRATION_DATABASE_URL را دریافت می‌کند.
آماده‌سازی اولیهٔ نقش‌ها و افزونه با DB_ADMIN_URL در اجرای جداگانه انجام می‌شود.

    docker compose exec -T -e APP_DB_PASSWORD web python -m app.db_roles

فقط وضعیت هر گام چاپ می‌شود؛ رمز هرگز. اجرای دوباره بی‌خطر است (رمز و دسترسی‌ها به‌روز می‌شوند).
"""
import json
import os
import sys
from argparse import ArgumentParser

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError

DEFAULT_ROLE = "pasineh_app"
DML = "SELECT, INSERT, UPDATE, DELETE"


def _engine(url: str):
    if url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg://", 1)
    return create_engine(url, hide_parameters=True)


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def ensure_role(admin_url: str, role: str, password: str) -> None:
    """نقش بدون هیچ امتیاز مدیریتی؛ رمز با literal امن psycopg ست می‌شود (در هیچ لاگی نمی‌آید)."""
    from psycopg import sql
    if role == make_url(admin_url).username:
        raise ValueError("نام نقش برنامه باید با حساب اجرایی این فرمان فرق داشته باشد.")
    engine = _engine(admin_url)
    try:
        with engine.begin() as conn:
            membership = conn.execute(text("""
                SELECT 1 FROM pg_auth_members
                JOIN pg_roles ON pg_roles.oid = pg_auth_members.member
                WHERE pg_roles.rolname = :role
            """), {"role": role}).first()
            if membership:
                raise ValueError(f"نقش {role} عضویت دیگری دارد. از یک نقش اختصاصی استفاده کنید.")
            exists = conn.execute(text("SELECT 1 FROM pg_roles WHERE rolname = :r"), {"r": role}).first()
            raw = conn.connection.dbapi_connection
            with raw.cursor() as cur:
                verb = "ALTER" if exists else "CREATE"
                cur.execute(sql.SQL(verb + " ROLE {} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
                                    " PASSWORD {}").format(sql.Identifier(role), sql.Literal(password)))
    finally:
        engine.dispose()


def grant(admin_url: str, role: str) -> None:
    """دسترسی ردیفی روی جدول‌ها و sequenceهای متعلق به حساب مهاجرت، از جمله اشیای تازه."""
    url = make_url(admin_url)
    owner = url.username or "postgres"
    if role == owner:
        raise ValueError("نقش سرویس‌ها و مالک ساختار دیتابیس باید متفاوت باشند.")
    r = _quote_ident(role)
    engine = _engine(admin_url)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql(f"GRANT CONNECT ON DATABASE {_quote_ident(url.database)} TO {r}")
            conn.exec_driver_sql(f"GRANT USAGE ON SCHEMA public TO {r}")
            conn.exec_driver_sql(f"REVOKE CREATE ON SCHEMA public FROM PUBLIC, {r}")
            for objects, privileges in (("TABLES", DML), ("SEQUENCES", "USAGE")):
                defaults = "ALTER DEFAULT PRIVILEGES IN SCHEMA public"
                conn.exec_driver_sql(f"{defaults} REVOKE ALL PRIVILEGES ON {objects} FROM {r}")
                conn.exec_driver_sql(f"{defaults} GRANT {privileges} ON {objects} TO {r}")

            relations = conn.execute(text("""
                SELECT relname, relkind FROM pg_class
                JOIN pg_namespace AS schema ON schema.oid = relnamespace
                WHERE nspname = 'public' AND relowner = current_user::regrole
                  AND relkind IN ('r', 'p', 'S')
            """)).all()
            for name, kind in relations:
                relation = f"public.{_quote_ident(name)}"
                object_type = "SEQUENCE" if kind == "S" else "TABLE"
                privileges = "USAGE" if kind == "S" else DML
                conn.exec_driver_sql(f"REVOKE ALL PRIVILEGES ON {object_type} {relation} FROM {r}")
                if name == "alembic_version":
                    conn.exec_driver_sql(f"GRANT SELECT (version_num) ON TABLE {relation} TO {r}")
                elif name != "demo_meta":
                    conn.exec_driver_sql(f"GRANT {privileges} ON {object_type} {relation} TO {r}")
    finally:
        engine.dispose()


def _migration_target() -> tuple[str, str]:
    url = os.getenv("MIGRATION_DATABASE_URL", "").strip()
    runtime = os.getenv("APP_DB_USER", "").strip() or DEFAULT_ROLE
    if not url or not make_url(url).username:
        raise ValueError("MIGRATION_DATABASE_URL و نام کاربر آن باید تنظیم شوند.")
    if make_url(url).username == runtime:
        raise ValueError("حساب مهاجرت باید از نقش وب و worker جدا باشد.")
    return url, runtime


def prepare() -> None:
    """حساب‌های اختصاصی و پیش‌نیاز PostgreSQL برای اجرای مهاجرت بدون کاربر مدیر."""
    migration_url, runtime = _migration_target()
    migration = make_url(migration_url)
    admin_url = os.getenv("DB_ADMIN_URL", "").strip()
    if not admin_url:
        raise ValueError("DB_ADMIN_URL فقط برای آماده‌سازی اولیه لازم است.")
    admin = make_url(admin_url)
    if (admin.host, admin.port or 5432, admin.database) != (migration.host, migration.port or 5432, migration.database):
        raise ValueError("آدرس آماده‌سازی و آدرس مهاجرت باید به یک دیتابیس اشاره کنند.")
    password = os.getenv("APP_DB_PASSWORD", "")
    if min(len(password), len(migration.password or "")) < 16:
        raise ValueError("برای هر حساب دیتابیس رمزی با دست‌کم ۱۶ نویسه تنظیم کنید.")

    owner = migration.username
    engine = _engine(admin_url)
    try:
        with engine.connect() as conn:
            other_owner = conn.execute(text("""
                SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tableowner <> :owner LIMIT 1
            """), {"owner": owner}).first()
            if other_owner:
                raise ValueError("برای دیتابیس موجود، حساب مهاجرت باید مالک فعلی جدول‌ها باشد.")
        if owner != admin.username:
            ensure_role(admin_url, owner, migration.password)
        ensure_role(admin_url, runtime, password)
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS pg_stat_statements")
            database = _quote_ident(admin.database)
            conn.exec_driver_sql(f"ALTER DATABASE {database} OWNER TO {_quote_ident(owner)}")
            conn.exec_driver_sql(f"ALTER SCHEMA public OWNER TO {_quote_ident(owner)}")
            conn.exec_driver_sql(f"REVOKE CREATE, TEMPORARY ON DATABASE {database} FROM PUBLIC, {_quote_ident(runtime)}")
            conn.exec_driver_sql(f"REVOKE CREATE ON SCHEMA public FROM PUBLIC, {_quote_ident(runtime)}")
    finally:
        engine.dispose()
    print(f"PASS  نقش اجرای {runtime} و حساب مهاجرت {owner} آماده‌اند")


def migrate() -> None:
    from alembic import command
    from alembic.config import Config

    migration_url, runtime = _migration_target()
    command.upgrade(Config("alembic.ini"), "head")
    grant(migration_url, runtime)
    print(f"PASS  مهاجرت با {make_url(migration_url).username} اجرا شد و دسترسی {runtime} اعمال شد")


def release_schema() -> None:
    from alembic.config import Config
    from alembic.runtime.migration import MigrationContext
    from alembic.script import ScriptDirectory

    url, runtime = _migration_target()
    engine = _engine(url)
    try:
        with engine.connect() as conn:
            owner, limited = conn.execute(text("""
                SELECT rolname, NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication
                    OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = role.oid))
                    AND pg_get_userbyid(nspowner) = current_user
                FROM pg_roles AS role, pg_namespace
                WHERE rolname = current_user AND nspname = 'public'
            """)).one()
            current = MigrationContext.configure(conn).get_current_heads()
    finally:
        engine.dispose()
    if not limited:
        raise ValueError("حساب مهاجرت باید مالک ساختار و دارای مجوزهای محدود باشد.")
    if len(current) != 1:
        raise ValueError("انتشار روی دیتابیس موجود به یک نسخهٔ فعال Alembic نیاز دارد.")
    scripts = ScriptDirectory.from_config(Config("alembic.ini"))
    if scripts.get_revision(current[0]) is None:
        raise ValueError("نسخهٔ فعلی دیتابیس برای این ایمیج شناخته‌شده نیست.")
    print(json.dumps({"current": current[0], "target": scripts.get_current_head(), "migration_role": owner,
                      "runtime_role": runtime}))


def database_exists(admin_url: str, name: str) -> bool:
    engine = _engine(make_url(admin_url).set(database="postgres").render_as_string(hide_password=False))
    try:
        with engine.connect() as conn:
            return conn.execute(text("SELECT 1 FROM pg_database WHERE datname = :n"), {"n": name}).first() is not None
    finally:
        engine.dispose()


def runtime_role() -> str | None:
    """نقشی که برنامه با آن وصل است (از DATABASE_URL)، اگر با کاربر مدیر (MIGRATION_DATABASE_URL) فرق دارد."""
    app_url, admin_url = os.getenv("DATABASE_URL", "").strip(), os.getenv("MIGRATION_DATABASE_URL", "").strip()
    if not app_url or not admin_url:
        return None
    role = make_url(app_url).username
    return role if role and role != make_url(admin_url).username else None


def _configure_existing_role() -> int:
    admin_url = os.getenv("MIGRATION_DATABASE_URL", "").strip()
    role = os.getenv("APP_DB_USER", "").strip() or DEFAULT_ROLE
    password = os.getenv("APP_DB_PASSWORD", "")
    if not admin_url:
        print("FAIL  MIGRATION_DATABASE_URL تنظیم نشده است.")
        return 1
    if len(password) < 16:
        print("FAIL  APP_DB_PASSWORD باید دست‌کم ۱۶ نویسه باشد.")
        return 1
    ensure_role(admin_url, role, password)
    print(f"PASS  نقش {role} بدون امتیاز مدیریتی ساخته/به‌روز شد")
    base = make_url(admin_url)
    targets = [base.database]
    demo = os.getenv("DEMO_DATABASE_URL", "").strip()
    if demo:
        demo_name = make_url(demo).database
        targets += [f"{demo_name}_template", demo_name]
    for name in targets:
        if name and database_exists(admin_url, name):
            grant(base.set(database=name).render_as_string(hide_password=False), role)
            print(f"PASS  دسترسی ردیفی روی {name}")
    print(f"بعدی: در .env  APP_DB_USER={role}  و  APP_DB_PASSWORD=...  سپس  docker compose up -d")
    return 0


def main() -> int:
    parser = ArgumentParser(description="مدیریت نقش‌های دیتابیس پسینه")
    parser.add_argument("action", nargs="?", choices=("prepare", "migrate", "release-schema"))
    action = parser.parse_args().action
    try:
        if action == "prepare":
            prepare()
        elif action == "migrate":
            migrate()
        elif action == "release-schema":
            release_schema()
        else:
            return _configure_existing_role()
    except ValueError as error:
        print(f"FAIL  {error}", file=sys.stderr)
        return 1
    except SQLAlchemyError as error:
        print(f"FAIL  عملیات نقش دیتابیس انجام نشد ({type(error).__name__}).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
