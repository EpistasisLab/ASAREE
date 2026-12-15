"""Record execution provenance and the active hosted execution release."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "14e7bf62fd03"
down_revision = "02cb73d41fc9"


def upgrade() -> None:
    op.add_column("protocol_revisions", sa.Column("execution_release", sa.Text()))
    op.add_column("protocol_revisions", sa.Column("execution_manifest", JSONB()))
    op.create_index("ix_protocol_revisions_execution_release", "protocol_revisions", ["execution_release"])
    op.create_table(
        "execution_deployment",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("active_release", sa.Text()),
        sa.Column("draining_release", sa.Text()),
        sa.CheckConstraint("id = 1", name="ck_execution_deployment_singleton"),
    )
    op.execute("INSERT INTO execution_deployment (id) VALUES (1)")
    op.create_table(
        "execution_release_artifacts",
        sa.Column("release", sa.Text(), primary_key=True),
        sa.Column("manifest", JSONB(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("execution_deployment")
    op.drop_table("execution_release_artifacts")
    op.drop_index("ix_protocol_revisions_execution_release", table_name="protocol_revisions")
    op.drop_column("protocol_revisions", "execution_release")
    op.drop_column("protocol_revisions", "execution_manifest")
