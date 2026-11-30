"""Set a retention deadline for driver identity files.

Revision ID: 0049_driver_identity_retention
Revises: 0048_webauthn_totp
"""
import sqlalchemy as sa
from alembic import op

revision = "0049_driver_identity_retention"
down_revision = "0048_webauthn_totp"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("driver_documents", sa.Column("expires_at", sa.DateTime(), nullable=True))
    # Existing rejected or inactive accounts get a full transition period.
    op.execute("""
        UPDATE driver_documents AS document
        SET expires_at = timezone('UTC', now()) + interval '90 days'
        FROM users AS driver
        WHERE document.user_id = driver.id
          AND document.organization_id = driver.organization_id
          AND driver.role = 'driver'
          AND (driver.driver_status = 'rejected' OR NOT driver.is_active)
          AND document.kind IN ('national_card', 'selfie', 'video', 'driving_license')
    """)
    op.create_index("ix_driver_documents_expires_at", "driver_documents", ["expires_at"])


def downgrade() -> None:
    op.drop_index("ix_driver_documents_expires_at", table_name="driver_documents")
    op.drop_column("driver_documents", "expires_at")
