"""Only a user's own, unused MCP servers can be deleted."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from test_experiment_archive import Context, context  # noqa: F401 -- shared fixture

from asaree.api import mcp_servers
from asaree.models.experiment import ResearchExperiment
from asaree.models.protocol import Protocol
from asaree.models.protocol_revision import ProtocolRevision
from asaree.services.mcp_server_usage import McpServerInUseError, require_unused


def _canvas(config: dict) -> dict:
    return {"nodes": [{"id": "tool", "type": "mcp_tool", "data": {"config": config}}], "edges": []}


async def _blocked_by(context: Context, server_id: uuid.UUID, name: str = "pubmed") -> str | None:  # noqa: F811
    async with context.sessions() as db:
        try:
            await require_unused(db, server_id=server_id, name=name, owner_id=context.experiment.owner_id)
        except McpServerInUseError as exc:
            return next(line for line in str(exc).splitlines() if line.startswith("•"))
    return None


async def test_usage_covers_the_draft_and_the_version_runs_use(context: Context) -> None:  # noqa: F811
    server_id, name = uuid.uuid4(), context.experiment.name
    assert await _blocked_by(context, server_id) is None

    async with context.sessions.begin() as db:
        (await db.get(Protocol, context.protocol.id)).graph = _canvas({"server_id": str(server_id)})
    assert await _blocked_by(context, server_id) == f"• {name}: canvas"

    async with context.sessions.begin() as db:
        version = await db.scalar(select(ProtocolRevision).where(ProtocolRevision.protocol_id == context.protocol.id))
        version.graph = _canvas({"server_id": None, "server_name": "pubmed"})
    assert await _blocked_by(context, server_id) == f"• {name}: canvas and published version"
    assert await _blocked_by(context, uuid.uuid4(), "other") is None

    # A superseded version no longer holds the server.
    async with context.sessions.begin() as db:
        protocol = await db.get(Protocol, context.protocol.id)
        protocol.graph, protocol.published_revision_id = _canvas({}), None
    assert await _blocked_by(context, server_id) is None

    async with context.sessions.begin() as db:
        experiment = await db.get(ResearchExperiment, context.experiment.id)
        experiment.measurement_plan = {"producers": [{"binding": {"config": {"server_id": str(server_id)}}}]}
        experiment.archived_at = datetime.now(UTC)
    assert await _blocked_by(context, server_id) == f"• {name} (archived): canvas"


@pytest.mark.parametrize(("name", "system", "status"), [
    ("scikit-learn-mcp", True, 404), ("okf-doc-notes", False, 409), ("okf-bundle-notes", False, 409),
    ("pubmed", False, 204),
])
async def test_only_user_added_servers_can_be_deleted(
    context: Context, monkeypatch: pytest.MonkeyPatch, name: str, system: bool, status: int,  # noqa: F811
) -> None:
    server = SimpleNamespace(
        id=uuid.uuid4(), name=name, is_system=system, owner_id=None if system else context.experiment.owner_id
    )
    deleted: list[uuid.UUID] = []

    async def get_server(_server_id: uuid.UUID) -> SimpleNamespace:
        return server

    async def active(_server_id: uuid.UUID) -> bool:
        return True

    async def delete_server(server_id: uuid.UUID) -> bool:
        deleted.append(server_id)
        return True

    monkeypatch.setattr(mcp_servers.mcp_service, "get_server", get_server)
    monkeypatch.setattr(mcp_servers.mcp_service, "delete_server", delete_server)
    monkeypatch.setattr(mcp_servers, "resource_active", active)
    context.client._transport.app.include_router(mcp_servers.router)
    response = await context.client.delete(f"/mcp-servers/{server.id}")
    assert response.status_code == status, response.text
    assert deleted == ([server.id] if status == 204 else [])
