"""Persist SSCC identifiers and their organization-level allocator.

Revision ID: 0052_package_sscc
Revises: 0051_pick_scan_replay
"""
import sqlalchemy as sa
from alembic import op

revision = "0052_package_sscc"
down_revision = "0051_pick_scan_replay"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("organizations", sa.Column("gs1_company_prefix", sa.String(12), nullable=True))
    op.add_column("organizations", sa.Column("gs1_next_serial", sa.BigInteger(), nullable=False, server_default="1"))
    op.add_column("organizations", sa.Column("gs1_prefix_locked", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.create_unique_constraint("uq_organizations_gs1_prefix", "organizations", ["gs1_company_prefix"])
    op.add_column("packages", sa.Column("sscc", sa.String(18), nullable=True))
    op.create_unique_constraint("uq_packages_sscc", "packages", ["sscc"])
    op.add_column("label_prints", sa.Column("label_format", sa.String(8), nullable=False, server_default="legacy"))
    op.create_check_constraint(
        "ck_label_prints_format", "label_prints",
        "label_format = 'legacy' OR (label_format = 'gs1' AND label_type = 'package')",
    )


def downgrade() -> None:
    op.drop_constraint("ck_label_prints_format", "label_prints", type_="check")
    op.drop_column("label_prints", "label_format")
    op.drop_constraint("uq_packages_sscc", "packages", type_="unique")
    op.drop_column("packages", "sscc")
    op.drop_constraint("uq_organizations_gs1_prefix", "organizations", type_="unique")
    op.drop_column("organizations", "gs1_prefix_locked")
    op.drop_column("organizations", "gs1_next_serial")
    op.drop_column("organizations", "gs1_company_prefix")
