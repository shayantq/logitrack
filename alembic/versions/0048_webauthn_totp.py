"""Encrypt TOTP secrets and add principal-scoped WebAuthn credentials.

Revision ID: 0048_webauthn_totp
Revises: 0047_tenant_rls
"""
import sqlalchemy as sa
from alembic import op

from app.core import totp_storage

revision = "0048_webauthn_totp"
down_revision = "0047_tenant_rls"
branch_labels = None
depends_on = None

_USERS = sa.table("users", sa.column("id", sa.Integer), sa.column("totp_secret", sa.Text))


def _rewrite_secrets(transform) -> None:
    connection = op.get_bind()
    # Read one batch at a time so large deployments do not collect all secrets in memory.
    last_id = 0
    while True:
        batch = connection.execute(sa.select(_USERS.c.id, _USERS.c.totp_secret).where(
            _USERS.c.id > last_id, _USERS.c.totp_secret.is_not(None),
        ).order_by(_USERS.c.id).limit(250)).all()
        if not batch:
            return
        for user_id, stored in batch:
            connection.execute(_USERS.update().where(_USERS.c.id == user_id).values(totp_secret=transform(user_id, stored)))
        last_id = batch[-1].id


def upgrade() -> None:
    op.alter_column("users", "totp_secret", type_=sa.Text(), existing_type=sa.String(64), existing_nullable=True)
    _rewrite_secrets(totp_storage.encrypt)
    op.add_column("users", sa.Column("passkey_handle", sa.LargeBinary(32), nullable=True))
    op.create_table(
        "passkey_credentials",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("credential_id", sa.LargeBinary, nullable=False, unique=True),
        sa.Column("public_key", sa.LargeBinary, nullable=False),
        sa.Column("sign_count", sa.BigInteger, nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("created_at", sa.DateTime, nullable=False),
        sa.Column("last_used_at", sa.DateTime, nullable=True),
    )
    op.create_index("ix_passkey_credentials_user_id", "passkey_credentials", ["user_id"])
    op.create_table(
        "passkey_challenges",
        sa.Column("value", sa.String(43), primary_key=True),
        sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("purpose", sa.String(12), nullable=False),
        sa.Column("token_version", sa.Integer, nullable=False),
        sa.Column("session_family", sa.String(32), nullable=True),
        sa.Column("expires_at", sa.DateTime, nullable=False),
        sa.UniqueConstraint("user_id", "purpose", name="uq_passkey_challenges_user_purpose"),
        sa.CheckConstraint("purpose IN ('registration', 'login')", name="ck_passkey_challenges_purpose"),
    )
    access = "(user_id = NULLIF(current_setting('pasineh.principal_id', true), '')::integer " \
        "OR current_setting('pasineh.system_scope', true) = 'on')"
    for table in ("passkey_credentials", "passkey_challenges"):
        op.execute(f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY principal_scope ON public.{table} USING {access} WITH CHECK {access}")


def downgrade() -> None:
    op.drop_table("passkey_challenges")
    op.drop_table("passkey_credentials")
    op.drop_column("users", "passkey_handle")
    _rewrite_secrets(totp_storage.decrypt)
    op.alter_column("users", "totp_secret", type_=sa.String(64), existing_type=sa.Text(), existing_nullable=True)
