"""Track leftovers of deleted experiments, and index the keys a delete cascades through."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "a4c8e2f61b37"
down_revision = "02cb73d41fc9"
branch_labels = None
depends_on = None

# Without these, every deleted replicate, run or cell scans the whole table.
INDEXES = (
    ("ix_result_job_members_replicate_id", "result_job_members", "replicate_id"),
    ("ix_result_job_members_run_id", "result_job_members", "run_id"),
    ("ix_result_cell_rollups_cell_id", "result_cell_rollups", "cell_id"),
    ("ix_result_cell_metrics_cell_id", "result_cell_metrics", "cell_id"),
)


def upgrade() -> None:
    op.create_table(
        "experiment_cleanups",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("experiment_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("targets", postgresql.JSONB(), nullable=False),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        if_not_exists=True,
    )
    for name, table, column in INDEXES:
        op.create_index(name, table, [column], if_not_exists=True)


def downgrade() -> None:
    for name, table, _column in INDEXES:
        op.drop_index(name, table_name=table, if_exists=True)
    op.drop_table("experiment_cleanups", if_exists=True)
