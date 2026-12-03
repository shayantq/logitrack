"""Backfill EPCIS observations and retain acknowledgments from the test receiver.

Revision ID: 0054_epcis_receipts
Revises: 0053_gs1_sample_prefixes
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import insert

from app.core import epcis

revision = "0054_epcis_receipts"
down_revision = "0053_gs1_sample_prefixes"
branch_labels = None
depends_on = None


def _backfill() -> None:
    connection = op.get_bind()
    connection.execute(sa.text("SELECT set_config('pasineh.system_scope', 'on', true)"))
    rows = connection.execute(sa.text("""
        SELECT p.id AS package_id, p.code AS package_code, p.created_at AS packed_at, p.sscc,
               o.organization_id, o.id AS order_id, o.tracking_code, o.warehouse_id, w.code AS warehouse_code,
               s.id AS shipment_id, s.code AS shipment_code,
               COALESCE(s.dispatched_at, (
                   SELECT min(h.changed_at) FROM order_status_history h
                   WHERE h.order_id = o.id AND h.to_status = 'picked_up' AND h.changed_at >= p.created_at
               )) AS shipped_at
        FROM packages p
        JOIN orders o ON o.id = p.order_id
        LEFT JOIN warehouses w ON w.id = o.warehouse_id
        LEFT JOIN shipments s ON s.id = o.shipment_id AND s.dispatched_at >= p.created_at
        WHERE p.sscc IS NOT NULL
        ORDER BY p.id
    """)).mappings()
    events = sa.table(
        "domain_events",
        sa.column("organization_id", sa.Integer), sa.column("occurred_at", sa.DateTime),
        sa.column("event_type", sa.String), sa.column("aggregate_type", sa.String),
        sa.column("aggregate_id", sa.Integer), sa.column("payload", sa.JSON),
        sa.column("idempotency_key", sa.String),
    )
    for row in rows:
        references = {field: row[field] for field in (
            "organization_id", "package_id", "package_code", "sscc", "order_id", "tracking_code",
            "warehouse_id", "warehouse_code",
        )}
        for step, when in (("packing", row["packed_at"]), ("shipping", row["shipped_at"])):
            if when is None:
                continue
            payload = epcis.event_payload(
                **references, step=step, when=when,
                shipment_id=row["shipment_id"] if step == "shipping" else None,
                shipment_code=row["shipment_code"] if step == "shipping" else None,
            )
            connection.execute(insert(events).values(
                organization_id=row["organization_id"], occurred_at=when,
                event_type=f"epcis.{step}", aggregate_type="package", aggregate_id=row["package_id"],
                payload=payload, idempotency_key=epcis.event_key(step, row["sscc"]),
            ).on_conflict_do_nothing(index_elements=["organization_id", "idempotency_key"]))


def enable_receipt_rls() -> None:
    op.execute("ALTER TABLE epcis_receipts ENABLE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY tenant_scope ON epcis_receipts
        USING (
            current_setting('pasineh.system_scope', true) = 'on'
            OR organization_id = NULLIF(current_setting('pasineh.organization_id', true), '')::integer
        )
        WITH CHECK (
            (
                current_setting('pasineh.system_scope', true) = 'on'
                OR organization_id = NULLIF(current_setting('pasineh.organization_id', true), '')::integer
            )
            AND EXISTS (
                SELECT 1 FROM domain_events d
                WHERE d.id = epcis_receipts.event_id AND d.organization_id = epcis_receipts.organization_id
                AND d.event_type IN ('epcis.packing', 'epcis.shipping')
            )
        )
    """)


def upgrade() -> None:
    op.create_table(
        "epcis_receipts",
        sa.Column("event_id", sa.Integer(), sa.ForeignKey("domain_events.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("organization_id", sa.Integer(), sa.ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False),
        sa.Column("capture_id", sa.String(36), nullable=False),
        sa.Column("received_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_epcis_receipts_organization_id", "epcis_receipts", ["organization_id"])
    enable_receipt_rls()
    _backfill()


def downgrade() -> None:
    op.drop_table("epcis_receipts")
    # Keep immutable observations for later readers or a fresh upgrade.
