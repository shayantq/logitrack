"""Persist delivery outcome and photo submission keys.

Revision ID: 0050_delivery_outbox
Revises: 0049_driver_identity_retention
"""
import sqlalchemy as sa
from alembic import op

revision = "0050_delivery_outbox"
down_revision = "0049_driver_identity_retention"
branch_labels = None
depends_on = None

TABLES = (
    ("delivery_attempts", "order_id", "uq_delivery_attempts_order_key"),
    ("delivery_evidence", "attempt_id", "uq_delivery_evidence_attempt_key"),
)


def upgrade() -> None:
    for table, parent, constraint in TABLES:
        op.add_column(table, sa.Column("idempotency_key", sa.String(64), nullable=True))
        op.add_column(table, sa.Column("request_hash", sa.String(64), nullable=True))
        op.create_unique_constraint(constraint, table, [parent, "idempotency_key"])


def downgrade() -> None:
    for table, _, constraint in reversed(TABLES):
        op.drop_constraint(constraint, table, type_="unique")
        op.drop_column(table, "request_hash")
        op.drop_column(table, "idempotency_key")
