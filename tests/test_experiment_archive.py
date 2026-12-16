"""Archiving waits for active runs, and an archived experiment is read-only."""

from __future__ import annotations

import os
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import asaree.api.protocols as protocol_api
from asaree.api import experiments as experiment_api
from asaree.api import result_jobs as result_jobs_api
from asaree.deps import get_current_user
from asaree.models import database
from asaree.models.experiment import ResearchExperiment
from asaree.models.protocol import Protocol
from asaree.models.protocol_run import ProtocolRun
from asaree.models.result_job import ResultJob
from asaree.services.experiments import create_experiment, delete_experiment
from asaree.services.protocol_revisions import publish_protocol
from asaree.services.protocols import create_protocol, delete_protocol
from asaree.services.users import get_user_by_email

GRAPH = {
    "nodes": [
        {"id": "agent", "type": "agent", "data": {"config": {"name": "answer"}}},
        {"id": "model", "type": "model_openai", "data": {"config": {}}},
    ],
    "edges": [{"id": "model-agent", "source": "model", "target": "agent", "targetHandle": "model"}],
}
ACTIVE_RUNS = "Stop or finish active runs before archiving."


class Context:
    def __init__(self, client: AsyncClient, sessions, experiment: ResearchExperiment, protocol: Protocol) -> None:
        self.client, self.sessions = client, sessions
        self.experiment, self.protocol = experiment, protocol

    async def add(self, record) -> None:
        async with self.sessions.begin() as db:
            db.add(record)

    async def archive(self, *, restore: bool = False, **extra):
        value = None if restore else datetime.now(UTC).isoformat()
        return await self.client.patch(f"/experiments/{self.experiment.id}", json={"archived_at": value, **extra})

    def run(self, **fields) -> ProtocolRun:
        return ProtocolRun(protocol_id=self.protocol.id, owner_id=self.experiment.owner_id, **fields)

    def batch(self, status: str) -> ResultJob:
        return ResultJob(
            owner_id=self.experiment.owner_id, experiment_id=self.experiment.id, protocol_id=self.protocol.id,
            kind="plan", status=status, request_key=uuid.uuid4().hex, params={}, progress={},
        )


@pytest_asyncio.fixture
async def context(monkeypatch: pytest.MonkeyPatch, row_test_users: None) -> AsyncIterator[Context]:
    engine = create_async_engine(os.environ["ASAREE_PRODUCT_DATABASE_URL"])
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(database, "_get_session_factory", lambda: sessions)

    async def enqueue(_run_id: uuid.UUID) -> None:
        return None

    monkeypatch.setattr(protocol_api, "enqueue_protocol_run", enqueue)
    async with sessions.begin() as db:
        user = await get_user_by_email(db, "test@test.com")
        assert user is not None
        experiment = await create_experiment(db, name=f"archive-{uuid.uuid4()}", owner_id=user.id)
        protocol = await create_protocol(
            db, name=f"archive-{uuid.uuid4()}", owner_id=user.id, experiment_id=experiment.id, graph=GRAPH
        )
        await publish_protocol(db, protocol, owner_id=user.id)
    app = FastAPI()
    for module in (experiment_api, protocol_api, result_jobs_api):
        app.include_router(module.router)
    app.dependency_overrides[get_current_user] = lambda: user
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            yield Context(client, sessions, experiment, protocol)
    finally:
        async with sessions.begin() as db:
            await delete_protocol(db, protocol.id)
            await delete_experiment(db, experiment.id)
        await engine.dispose()


@pytest.mark.parametrize("fields", [
    {"status": "pending"}, {"status": "running"}, {"status": "finalizing"},
    {"status": "running", "is_test_run": True}, {"status": "running", "target_node_id": "agent"},
])
async def test_archive_is_refused_while_a_run_is_active(context: Context, fields: dict) -> None:
    run = context.run(**fields)
    await context.add(run)
    response = await context.archive()
    assert (response.status_code, response.json()["detail"]) == (409, ACTIVE_RUNS)

    async with context.sessions.begin() as db:
        (await db.get(ProtocolRun, run.id)).status = "cancelled"
    assert (await context.archive()).status_code == 200


async def test_archive_waits_for_confirmed_batches_but_not_previews(context: Context) -> None:
    preview = context.batch("awaiting_confirmation")
    await context.add(preview)
    assert (await context.archive()).status_code == 200

    confirm = f"/experiments/{context.experiment.id}/execution-results/jobs/{preview.id}/confirm"
    assert (await context.client.post(confirm)).status_code == 409
    assert (await context.archive(restore=True)).status_code == 200
    assert (await context.client.post(confirm)).status_code == 202
    response = await context.archive()
    assert (response.status_code, response.json()["detail"]) == (409, ACTIVE_RUNS)


async def test_archived_experiment_is_readable_but_rejects_changes_and_runs(context: Context) -> None:
    assert (await context.archive()).status_code == 200
    experiment, protocol = f"/experiments/{context.experiment.id}", f"/protocols/{context.protocol.id}"
    client = context.client

    assert (await client.get(experiment)).status_code == 200
    assert (await client.get(protocol)).status_code == 200
    for method, url, body in [
        ("PATCH", experiment, {"name": "renamed"}),
        ("POST", f"{experiment}/lock", None),
        ("POST", f"{experiment}/unlock", None),
        ("POST", f"{experiment}/generate-design", None),
        ("PUT", f"{experiment}/replicates/a", {"factor_values": {}}),
        ("PATCH", protocol, {"graph": GRAPH}),
        ("POST", f"{protocol}/publish", None),
        ("DELETE", protocol, None),
        ("POST", f"{protocol}/runs", None),
        ("POST", f"{protocol}/test-runs", None),
        ("POST", f"{protocol}/cell-runs", None),
        ("POST", f"{protocol}/nodes/agent/run", None),
    ]:
        response = await client.request(method, url, json=body)
        assert response.status_code == 409, (method, url, response.text)
        assert response.json()["detail"].startswith("Experiment is archived."), (method, url)

    restored = await context.archive(restore=True, description="kept")
    assert restored.status_code == 200
    assert restored.json()["archived_at"] is None
    assert (await client.post(f"{protocol}/runs")).status_code == 201
