"""A factor's declaration and its canvas bindings are saved together or not at all."""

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
from asaree.deps import get_current_user
from asaree.models import database
from asaree.models.experiment import ResearchExperiment
from asaree.models.protocol import Protocol
from asaree.services.experiments import create_experiment, delete_experiment, get_experiment
from asaree.services.protocols import create_protocol, delete_protocol, get_protocol
from asaree.services.users import get_user_by_email


def graph(bindings: dict[str, str] | None = None) -> dict:
    return {
        "nodes": [{
            "id": "agent", "type": "agent", "position": {"x": 0, "y": 0},
            "data": {"label": "Writer", "config": {"prompt": "Original"}, "factor_bindings": bindings or {}},
        }],
        "edges": [],
    }


TONE = {"name": "Tone", "level_type": "text", "levels": ["Original", "Formal"], "level_labels": ["original", "formal"]}


class Context:
    def __init__(self, client: AsyncClient, sessions, experiment: ResearchExperiment, protocol: Protocol) -> None:
        self.client, self.sessions = client, sessions
        self.experiment, self.protocol = experiment, protocol

    async def save(
        self, factors: list[dict], bindings: dict[str, str] | None = None, protocol_id: uuid.UUID | None = None,
    ):
        url = f"/protocols/{protocol_id or self.protocol.id}/factors"
        return await self.client.put(url, json={"factors": factors, "graph": graph(bindings)})

    async def stored(self) -> tuple[dict, dict]:
        async with self.sessions.begin() as db:
            experiment = await get_experiment(db, self.experiment.id)
            protocol = await get_protocol(db, self.protocol.id)
            assert experiment is not None and protocol is not None
            return experiment.design_spec or {}, protocol.graph

    async def set_experiment(self, **fields) -> None:
        async with self.sessions.begin() as db:
            experiment = await get_experiment(db, self.experiment.id)
            assert experiment is not None
            for key, value in fields.items():
                setattr(experiment, key, value)


@pytest_asyncio.fixture
async def context(monkeypatch: pytest.MonkeyPatch, row_test_users: None) -> AsyncIterator[Context]:
    engine = create_async_engine(os.environ["ASAREE_PRODUCT_DATABASE_URL"])
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(database, "_get_session_factory", lambda: sessions)
    async with sessions.begin() as db:
        user = await get_user_by_email(db, "test@test.com")
        assert user is not None
        experiment = await create_experiment(db, name=f"factors-{uuid.uuid4()}", owner_id=user.id)
        experiment.design_spec = {"factors": [], "replicates": 3}
        protocol = await create_protocol(
            db, name=f"factors-{uuid.uuid4()}", owner_id=user.id, experiment_id=experiment.id, graph=graph(),
        )
    app = FastAPI()
    app.include_router(protocol_api.router)
    app.dependency_overrides[get_current_user] = lambda: user
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            yield Context(client, sessions, experiment, protocol)
    finally:
        async with sessions.begin() as db:
            await delete_protocol(db, protocol.id)
            await delete_experiment(db, experiment.id)
        await engine.dispose()


async def test_saves_the_declaration_and_the_binding_together(context: Context) -> None:
    response = await context.save([TONE], {"config.prompt": "Tone"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert [factor["name"] for factor in body["experiment"]["design_spec"]["factors"]] == ["Tone"]
    assert body["protocol"]["graph"]["nodes"][0]["data"]["factor_bindings"] == {"config.prompt": "Tone"}
    design, stored_graph = await context.stored()
    assert [factor["name"] for factor in design["factors"]] == ["Tone"]
    assert stored_graph["nodes"][0]["data"]["factor_bindings"] == {"config.prompt": "Tone"}
    # The rest of the design is not the request's to replace.
    assert design["replicates"] == 3


async def test_keeps_neither_write_when_the_second_fails(context: Context, monkeypatch: pytest.MonkeyPatch) -> None:
    async def refuse(*_args, **_kwargs):
        raise ValueError("design refused")

    monkeypatch.setattr(protocol_api, "update_experiment", refuse)
    response = await context.save([TONE], {"config.prompt": "Tone"})

    assert response.status_code == 422
    assert response.json()["detail"] == "design refused"
    design, stored_graph = await context.stored()
    assert design["factors"] == []
    assert stored_graph["nodes"][0]["data"]["factor_bindings"] == {}


async def test_rejects_an_invalid_graph_without_declaring_the_factor(context: Context) -> None:
    invalid = graph({"config.prompt": "Tone"})
    invalid["nodes"].append({"id": "skill", "type": "skill", "position": {"x": 0, "y": 0},
                             "data": {"label": "Skill", "config": {"skill_id": "not-a-skill"}}})

    url = f"/protocols/{context.protocol.id}/factors"
    response = await context.client.put(url, json={"factors": [TONE], "graph": invalid})

    assert response.status_code == 422
    assert "invalid skill ID" in response.json()["detail"]
    design, stored_graph = await context.stored()
    assert design["factors"] == []
    assert [node["id"] for node in stored_graph["nodes"]] == ["agent"]


async def test_refuses_a_locked_experiment(context: Context) -> None:
    await context.set_experiment(locked_at=datetime.now(UTC))

    response = await context.save([TONE], {"config.prompt": "Tone"})

    assert response.status_code == 409
    assert response.json()["detail"].startswith("Experiment is locked.")
    design, _graph = await context.stored()
    assert design["factors"] == []


async def test_refuses_an_archived_experiment(context: Context) -> None:
    await context.set_experiment(archived_at=datetime.now(UTC))

    response = await context.save([TONE], {"config.prompt": "Tone"})

    assert response.status_code == 409
    assert response.json()["detail"].startswith("Experiment is archived.")


async def test_refuses_a_protocol_without_an_experiment(context: Context) -> None:
    async with context.sessions.begin() as db:
        detached = await create_protocol(
            db, name=f"factors-{uuid.uuid4()}", owner_id=context.experiment.owner_id, graph=graph(),
        )
    try:
        response = await context.save([TONE], protocol_id=detached.id)
        assert response.status_code == 409
    finally:
        async with context.sessions.begin() as db:
            await delete_protocol(db, detached.id)


async def test_hides_another_users_protocol(context: Context) -> None:
    async with context.sessions.begin() as db:
        other = await get_user_by_email(db, "other@test.com")
        assert other is not None
        foreign = await create_protocol(db, name=f"factors-{uuid.uuid4()}", owner_id=other.id, graph=graph())
    try:
        response = await context.save([TONE], protocol_id=foreign.id)
        assert response.status_code == 404
    finally:
        async with context.sessions.begin() as db:
            await delete_protocol(db, foreign.id)
