"""Which experiments still depend on a registered MCP server.

Servers live in Motoro's database and canvases here, so no foreign key can
answer this. It matters because a run whose server is gone doesn't fail: the
agent just never sees those tools, and the results quietly mean something else.
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import cast, func, select
from sqlalchemy.dialects.postgresql import JSONB, JSONPATH
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.experiment import ResearchExperiment
from asaree.models.protocol import Protocol
from asaree.models.protocol_revision import ProtocolRevision

# By name as well as id: runs resolve tools by name, and an imported canvas can
# carry the name alone.
_REFERENCE = "$.** ? (@.server_id == $id || @.server_name == $name)"


class McpServerInUseError(ValueError):
    def __init__(self, uses: list[str]) -> None:
        listed = [f"• {use}" for use in uses[:5]]
        if len(uses) > 5:
            listed.append(f"• And {len(uses) - 5} more")
        super().__init__(
            "This MCP server can’t be deleted while it’s in use.\n\nUsed by:\n" + "\n".join(listed)
            + "\n\nRemove it from the canvas and publish the change, or delete the experiment, then try again."
        )


async def require_unused(db: AsyncSession, *, server_id: uuid.UUID, name: str, owner_id: uuid.UUID) -> None:
    """Raise if an editable canvas or the version new runs use needs the server.

    Superseded versions don't count: nothing runs them any more, and counting
    them would make a server impossible to delete once it had been published."""
    variables = cast({"id": str(server_id), "name": name}, JSONB)

    def refers(column: Any) -> Any:
        return func.coalesce(func.jsonb_path_exists(column, cast(_REFERENCE, JSONPATH), variables), False)

    draft = (
        refers(Protocol.graph) | refers(ResearchExperiment.design_spec) | refers(ResearchExperiment.measurement_plan)
    ).label("draft")
    published = (refers(ProtocolRevision.graph) | refers(ProtocolRevision.experiment_snapshot)).label("published")
    rows = await db.execute(
        select(ResearchExperiment.name, ResearchExperiment.archived_at, draft, published)
        .join(Protocol, Protocol.experiment_id == ResearchExperiment.id)
        .outerjoin(ProtocolRevision, ProtocolRevision.id == Protocol.published_revision_id)
        .where(ResearchExperiment.owner_id == owner_id, draft | published)
        .order_by(ResearchExperiment.name)
    )
    uses = [
        f"{experiment}{' (archived)' if archived_at else ''}: "
        + " and ".join(
            place for place, used in (("canvas", in_draft), ("published version", in_published)) if used
        )
        for experiment, archived_at, in_draft, in_published in rows
    ]
    if uses:
        raise McpServerInUseError(uses)
