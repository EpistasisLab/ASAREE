"""Persist Memory node contributions per protocol Attempt."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "02cb73d41fc9"
down_revision = "f23b45c67d89"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "protocol_run_memory",
        sa.Column("protocol_run_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("memory_node_id", sa.Text(), nullable=False),
        sa.Column("preset", sa.String(16), nullable=False),
        sa.Column("contributions", postgresql.JSONB(), nullable=False),
        sa.ForeignKeyConstraint(["protocol_run_id"], ["protocol_runs.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("protocol_run_id", "memory_node_id"),
        sa.CheckConstraint("preset IN ('short_summary', 'summary')", name="protocol_run_memory_preset"),
        if_not_exists=True,
    )


def downgrade() -> None:
    op.drop_table("protocol_run_memory", if_exists=True)
