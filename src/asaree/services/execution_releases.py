"""Execution identity and the transaction boundary for accepting work."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from importlib.metadata import PackageNotFoundError, version
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.config import get_settings


class ExecutionReleaseClosedError(ValueError):
    pass


def execution_release() -> str:
    if release := get_settings().execution_release:
        return release
    try:
        return f"asaree:{version('asaree')}"
    except PackageNotFoundError:
        return "asaree:source"


def installed_execution_manifest() -> dict[str, Any]:
    packages = (
        "asaree", "motoro", "asaree-workspace-core", "asaree-sklearn-core", "scikit-learn-mcp",
        "asaree-sklearn-dc", "asaree-sklearn-eda", "asaree-sklearn-fs", "asaree-sklearn-fte",
        "asaree-sklearn-model", "asaree-sklearn-stats",
    )
    software = {}
    for package in packages:
        try:
            software[package] = version(package)
        except PackageNotFoundError:
            software[package] = None
    return {"image": get_settings().execution_image, "software": software}


async def publication_execution_manifest(db: AsyncSession, release: str) -> dict[str, Any]:
    if get_settings().execution_release is None:
        return installed_execution_manifest()
    return (await db.execute(text(
        "SELECT manifest FROM execution_release_artifacts WHERE release = :release"
    ), {"release": release})).scalar_one()


def release_queue(base: str = "arq:queue") -> str:
    release = get_settings().execution_release
    return f"{base}:{release}" if release else base


async def accepting_release(db: AsyncSession) -> str:
    release = execution_release()
    if get_settings().execution_release is not None:
        # Share the lock with other requests and exclude the operator's cutover
        # until accepted work has been committed by this request.
        active = await db.scalar(text("SELECT active_release FROM execution_deployment WHERE id = 1 FOR SHARE"))
        if active != release:
            raise ExecutionReleaseClosedError("The execution release changed. Reload and try again.")
    return release


def release_is_closed(publication_release: str | None) -> bool:
    if publication_release is None and get_settings().execution_release is None:
        return False
    return publication_release != execution_release()


@asynccontextmanager
async def active_release_lock() -> AsyncIterator[bool]:
    if get_settings().execution_release is None:
        yield True
        return
    from asaree.models.database import get_session

    async with get_session() as db:
        try:
            await accepting_release(db)
        except ExecutionReleaseClosedError:
            yield False
        else:
            yield True


async def accept_submission(db: AsyncSession, publication_release: str | None) -> None:
    await accepting_release(db)
    if release_is_closed(publication_release):
        raise ExecutionReleaseClosedError(
            "This experiment version's execution release is closed. Publish a new version to submit work."
        )
