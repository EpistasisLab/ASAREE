"""Remove what a deleted experiment left in Motoro's database and on disk.

Runs in the result worker. Every step is safe to repeat, so a failure keeps the
row and the next tick starts again.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import shutil
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from motoro.runner import delete_agent, list_agents
from sqlalchemy import func, select, update

from asaree.config import get_settings
from asaree.models.database import get_session
from asaree.models.experiment_cleanup import ExperimentCleanup
from asaree.services.managed_storage import roots
from asaree.services.result_exports import EXPORT_LOCK, remove_export_files

logger = logging.getLogger(__name__)


async def _delete_agents(cleanup: ExperimentCleanup) -> None:
    """Agents are named after the canvas node they run; see ``_sync_durable_agent``."""
    prefixes = [f"protocol-{identifier}-" for identifier in cleanup.targets["protocol_ids"]]
    # Written by releases that gave each experiment its own metric judge.
    prefixes.append(f"experiment-metric-judge-{cleanup.experiment_id}")
    for prefix in prefixes:
        while agents := await list_agents(owner_id=cleanup.owner_id, name_prefix=prefix):
            for agent in agents:
                await delete_agent(agent.id)


def _remove_tree(path: Path) -> None:
    with contextlib.suppress(FileNotFoundError):
        shutil.rmtree(path)


def _remove_files(experiment_id: uuid.UUID, targets: dict[str, Any]) -> None:
    workspaces = roots()["workspaces"]
    _remove_tree(workspaces / str(experiment_id))
    # The second location predates managed storage.
    for attempts in (workspaces / "_protocol_runs", Path(get_settings().data_root) / "_protocol_runs"):
        if attempts.is_dir():
            for identifier in targets["run_ids"]:
                _remove_tree(attempts / str(uuid.UUID(identifier)))
    for identifier in targets["export_job_ids"]:
        remove_export_files(uuid.UUID(identifier))


async def clean_deleted_experiment(identifier: uuid.UUID) -> None:
    try:
        async with get_session() as db:
            cleanup = await db.scalar(
                select(ExperimentCleanup).where(ExperimentCleanup.id == identifier).with_for_update(skip_locked=True)
            )
            if cleanup is None:
                return
            # An export that was already running writes its file at the very
            # end. It holds this lock throughout, so wait for it to finish.
            if cleanup.targets["export_job_ids"] and not await db.scalar(
                select(func.pg_try_advisory_xact_lock(EXPORT_LOCK))
            ):
                return
            await _delete_agents(cleanup)
            await asyncio.to_thread(_remove_files, cleanup.experiment_id, cleanup.targets)
            await db.delete(cleanup)
    except Exception as exc:
        logger.exception("experiment_cleanup_failed", extra={"cleanup_id": str(identifier)})
        async with get_session() as db:
            await db.execute(
                update(ExperimentCleanup)
                .where(ExperimentCleanup.id == identifier)
                .values(error=str(exc)[:2000], updated_at=datetime.now(UTC))
            )


async def clean_deleted_experiments(_ctx: dict[str, Any]) -> None:
    # Failures move to the back of the queue, so one can't block the rest.
    async with get_session() as db:
        identifiers = list(
            (await db.scalars(select(ExperimentCleanup.id).order_by(ExperimentCleanup.updated_at).limit(4))).all()
        )
    for identifier in identifiers:
        await clean_deleted_experiment(identifier)
