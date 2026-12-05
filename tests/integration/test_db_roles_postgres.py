"""نقش محدود برنامه (app/db_roles.py) روی PostgreSQL واقعی: خواندن/نوشتن ردیف بله؛ تغییر ساختار، ساخت نقش و خاموش‌کردن trigger نه."""
import secrets

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app import db_roles
from app.services import readiness_service
from tests.integration.conftest import TEST_DATABASE_URL

ROLE = "pasineh_test_app"


def _psycopg(url: str) -> str:
    return url.replace("postgresql://", "postgresql+psycopg://", 1)


@pytest.fixture()
def runtime_engine():
    password = secrets.token_urlsafe(24)
    db_roles.ensure_role(TEST_DATABASE_URL, ROLE, password)
    db_roles.ensure_role(TEST_DATABASE_URL, ROLE, password)            # اجرای دوباره بی‌خطر است
    db_roles.grant(TEST_DATABASE_URL, ROLE)
    url = make_url(TEST_DATABASE_URL).set(username=ROLE, password=password).render_as_string(hide_password=False)
    engine = create_engine(_psycopg(url))
    try:
        yield engine
    finally:
        engine.dispose()
        admin = create_engine(_psycopg(TEST_DATABASE_URL), isolation_level="AUTOCOMMIT")
        with admin.connect() as conn:
            conn.execute(text(f'DROP OWNED BY "{ROLE}"'))
            conn.execute(text(f'DROP ROLE "{ROLE}"'))
        admin.dispose()


def test_runtime_role_has_row_access_only(runtime_engine):
    with runtime_engine.connect() as conn:
        superuser, bypass, createdb, createrole = conn.execute(text(
            "SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user")).one()
        assert not (superuser or bypass or createdb or createrole)
        for table in ("organizations", "orders", "stock_movements", "audit_logs"):
            for privilege in ("SELECT", "INSERT", "UPDATE", "DELETE"):
                assert conn.execute(text("SELECT has_table_privilege(current_user, :t, :p)"),
                                    {"t": table, "p": privilege}).scalar(), (table, privilege)
            assert not conn.execute(text("SELECT has_table_privilege(current_user, :t, 'TRUNCATE')"), {"t": table}).scalar()
        assert conn.execute(text("SELECT has_sequence_privilege(current_user, 'orders_id_seq', 'USAGE')")).scalar()
        assert not conn.execute(text("SELECT has_sequence_privilege(current_user, 'orders_id_seq', 'UPDATE')")).scalar()
        conn.execute(text("SELECT count(*) FROM organizations")).scalar()


def test_readiness_checks_survive_an_unavailable_revision(runtime_engine):
    with Session(runtime_engine) as db:
        assert readiness_service._schema(db)["status"] == "warn"
        assert db.scalar(text("SELECT 1")) == 1


def test_runtime_role_can_only_read_the_revision_number(runtime_engine):
    revision = ScriptDirectory.from_config(Config("alembic.ini")).get_current_head()
    admin = create_engine(_psycopg(TEST_DATABASE_URL))
    try:
        with admin.begin() as conn:
            conn.execute(text("CREATE TABLE alembic_version (version_num varchar(32) PRIMARY KEY)"))
            conn.execute(text("INSERT INTO alembic_version (version_num) VALUES (:revision)"), {"revision": revision})
        db_roles.grant(TEST_DATABASE_URL, ROLE)
        with Session(runtime_engine) as db:
            assert db.scalar(text("SELECT has_table_privilege('alembic_version', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')")) is False
            assert db.scalar(text("SELECT has_column_privilege('alembic_version', 'version_num', 'SELECT')")) is True
            assert db.scalar(text("SELECT has_column_privilege('alembic_version', 'version_num', 'INSERT, UPDATE')")) is False
            assert readiness_service._schema(db)["status"] == "pass"
        with admin.begin() as conn:
            conn.execute(text("UPDATE alembic_version SET version_num = 'test_previous_revision'"))
        with Session(runtime_engine) as db:
            assert readiness_service._schema(db)["status"] == "fail"
    finally:
        with admin.begin() as conn:
            conn.execute(text("DROP TABLE IF EXISTS alembic_version"))
        admin.dispose()


@pytest.mark.parametrize("statement", [
    "DROP TABLE organizations",
    "ALTER TABLE orders ADD COLUMN hacked integer",
    "CREATE TABLE intruder (id integer)",
    "ALTER TABLE stock_movements DISABLE TRIGGER ALL",
    "CREATE ROLE intruder",
    "CREATE DATABASE intruder",
])
def test_runtime_role_cannot_change_structure_or_roles(runtime_engine, statement):
    with runtime_engine.connect() as conn:
        with pytest.raises(DBAPIError):
            conn.execute(text(statement))
        conn.rollback()
