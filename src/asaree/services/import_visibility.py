"""ASAREE's activation barrier for resources staged in another database."""
import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.database import get_session
from asaree.models.package_import import ImportedIdentity, PackageImport


def staged_registration() -> Any:
    """Only newly registered resources belong to an import's activation barrier."""
    return (ImportedIdentity.kind.not_in(['resource_choice', 'runtime_mcp'])
            & ImportedIdentity.provenance['reused'].as_boolean().is_not(True))


def active_identity(column: Any) -> Any:
    return ~select(ImportedIdentity.import_id).join(PackageImport).where(
        ImportedIdentity.local_id == column, PackageImport.status != 'completed', staged_registration(),
    ).exists()


async def _active_resources(db: AsyncSession, resources: Sequence[Any]) -> list[Any]:
    identifiers = [resource.id for resource in resources]
    pending = set((await db.scalars(select(ImportedIdentity.local_id).join(PackageImport).where(
        ImportedIdentity.local_id.in_(identifiers), PackageImport.status != 'completed', staged_registration(),
    ))).all())
    return [resource for resource in resources if resource.id not in pending]


async def active_resources(resources: Sequence[Any], *, db: AsyncSession | None = None) -> list[Any]:
    if not resources:
        return []
    if db is not None:
        return await _active_resources(db, resources)
    async with get_session() as db:
        return await _active_resources(db, resources)


async def resource_active(identifier: uuid.UUID) -> bool:
    async with get_session() as db:
        return not bool(await db.scalar(select(ImportedIdentity.import_id).join(PackageImport).where(
            ImportedIdentity.local_id == identifier, PackageImport.status != 'completed', staged_registration(),
        ).limit(1)))
