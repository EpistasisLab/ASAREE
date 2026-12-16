"""What a permanently deleted experiment left outside ASAREE's own database.

Agents live in Motoro's database and workspaces on disk, so neither can be
removed in the transaction that deletes the experiment. That transaction writes
one of these rows instead; the result worker acts on it and removes it when
everything is gone, retrying until then (``services.experiment_cleanup``).
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from asaree.models.base import Base, TimestampMixin, generate_uuid


class ExperimentCleanup(Base, TimestampMixin):
    __tablename__ = "experiment_cleanups"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=generate_uuid)
    # No foreign keys: the experiment is already gone, and leftovers still need
    # removing if the account that owned them goes too.
    experiment_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), nullable=False)
    # {"protocol_ids": [...], "run_ids": [...], "export_job_ids": [...]}
    targets: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
