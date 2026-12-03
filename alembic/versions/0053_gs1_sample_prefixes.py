"""Reserve GS1 sample prefixes for organizations and record notice acknowledgements.

Revision ID: 0053_gs1_sample_prefixes
Revises: 0052_package_sscc
"""
import sqlalchemy as sa
from alembic import op

from app.core.gs1_samples import allocate_sample_prefix

revision = "0053_gs1_sample_prefixes"
down_revision = "0052_package_sscc"
branch_labels = None
depends_on = None


def upgrade() -> None:
    prefixes = op.create_table("gs1_sample_prefixes", sa.Column("prefix", sa.String(12), primary_key=True))
    op.add_column("organizations", sa.Column("gs1_sample_prefix", sa.String(12), nullable=True))
    op.add_column("users", sa.Column("gs1_sample_prefix_acknowledged", sa.String(12), nullable=True))

    connection = op.get_bind()
    connection.execute(sa.text("SELECT set_config('pasineh.system_scope', 'on', true)"))
    issued = {
        (organization_id, code[1:13])
        for organization_id, code in connection.execute(sa.text("""
            SELECT organization_id, sscc AS code FROM packages WHERE sscc LIKE '_952%'
            UNION
            SELECT organization_id, target_code FROM label_prints
            WHERE label_format = 'gs1' AND target_code LIKE '_952%'
        """))
        if len(code) == 18 and code.isascii() and code.isdigit()
    }
    reserved = sorted({prefix for _, prefix in issued})
    if reserved:
        connection.execute(prefixes.insert(), [{"prefix": prefix} for prefix in reserved])

    organization_ids = connection.execute(sa.text("SELECT id FROM organizations ORDER BY id")).scalars().all()
    for organization_id in organization_ids:
        legacy = f"952{organization_id:09d}"
        prefix = legacy if (organization_id, legacy) in issued else allocate_sample_prefix(connection)
        connection.execute(
            sa.text("UPDATE organizations SET gs1_sample_prefix = :prefix WHERE id = :organization_id"),
            {"prefix": prefix, "organization_id": organization_id},
        )

    op.alter_column("organizations", "gs1_sample_prefix", existing_type=sa.String(12), nullable=False)
    op.create_foreign_key(
        "fk_organizations_gs1_sample_prefix", "organizations", "gs1_sample_prefixes",
        ["gs1_sample_prefix"], ["prefix"],
    )
    op.create_unique_constraint("uq_organizations_gs1_sample_prefix", "organizations", ["gs1_sample_prefix"])


def downgrade() -> None:
    op.drop_constraint("uq_organizations_gs1_sample_prefix", "organizations", type_="unique")
    op.drop_constraint("fk_organizations_gs1_sample_prefix", "organizations", type_="foreignkey")
    op.drop_column("users", "gs1_sample_prefix_acknowledged")
    op.drop_column("organizations", "gs1_sample_prefix")
    op.drop_table("gs1_sample_prefixes")
