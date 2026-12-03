"""Record picking submission keys on the corresponding domain event.

Revision ID: 0051_pick_scan_replay
Revises: 0050_delivery_outbox
"""
import sqlalchemy as sa
from alembic import op

revision = "0051_pick_scan_replay"
down_revision = "0050_delivery_outbox"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("domain_events", sa.Column("idempotency_key", sa.String(64), nullable=True))
    op.add_column("domain_events", sa.Column("request_hash", sa.String(64), nullable=True))
    op.create_unique_constraint("uq_domain_events_idempotency", "domain_events", ["organization_id", "idempotency_key"])


def downgrade() -> None:
    op.drop_constraint("uq_domain_events_idempotency", "domain_events", type_="unique")
    op.drop_column("domain_events", "request_hash")
    op.drop_column("domain_events", "idempotency_key")
