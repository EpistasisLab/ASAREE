"""Archived experiments are read-only until they are restored."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select

from asaree.deps import DbSession
from asaree.models.experiment import ResearchExperiment
from asaree.models.protocol import Protocol
from asaree.services.protocol_runs import has_active_runs


def reject_archived(experiment: Any) -> None:
    if experiment is not None and experiment.archived_at is not None:
        raise HTTPException(status_code=409, detail="Experiment is archived. Restore it before making changes.")


async def _hold_off_new_runs(db: DbSession, experiment_id: uuid.UUID) -> None:
    """Take the same protocol lock as ``require_runnable`` and the batch planner,
    so a run can't start between the caller's check and its commit."""
    await db.execute(
        select(Protocol.id)
        .where(Protocol.experiment_id == experiment_id)
        .order_by(Protocol.id)
        .with_for_update(key_share=True)
    )


async def require_archivable(db: DbSession, experiment_id: uuid.UUID) -> None:
    """Refuse to hide an experiment whose runs are still spending money."""
    await _hold_off_new_runs(db, experiment_id)
    if await has_active_runs(db, experiment_id):
        raise HTTPException(status_code=409, detail="Stop or finish active runs before archiving.")


async def require_deletable(db: DbSession, experiment_id: uuid.UUID) -> None:
    """Deleting is a second, deliberate step after archiving."""
    await _hold_off_new_runs(db, experiment_id)
    # Read under the lock: it may have been restored, and run, meanwhile.
    archived_at = await db.scalar(
        select(ResearchExperiment.archived_at).where(ResearchExperiment.id == experiment_id).with_for_update()
    )
    if archived_at is None:
        raise HTTPException(status_code=409, detail="Archive this experiment before deleting it permanently.")
    if await has_active_runs(db, experiment_id):
        raise HTTPException(status_code=409, detail="Stop or finish active runs before deleting this experiment.")


async def require_runnable(db: DbSession, protocol_id: uuid.UUID) -> None:
    """Call before creating or confirming runs, ahead of any other row lock."""
    await db.execute(select(Protocol.id).where(Protocol.id == protocol_id).with_for_update(key_share=True))
    # A column read, not the ORM object: it must see an archive that committed
    # while this request waited for the lock.
    archived_at = await db.scalar(
        select(ResearchExperiment.archived_at)
        .join(Protocol, Protocol.experiment_id == ResearchExperiment.id)
        .where(Protocol.id == protocol_id)
    )
    if archived_at is not None:
        raise HTTPException(status_code=409, detail="Experiment is archived. Restore it before running it.")
