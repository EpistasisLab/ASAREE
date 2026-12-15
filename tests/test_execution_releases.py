from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from asaree import deployment
from asaree.services import execution_releases
from asaree.worker import enqueue

OLD = "sha256:" + "a" * 64
NEW = "sha256:" + "b" * 64


@pytest.mark.asyncio
async def test_submission_requires_both_the_accepting_worker_release_and_its_publication(monkeypatch):
    db = SimpleNamespace(scalar=AsyncMock(return_value=OLD))
    monkeypatch.setattr(execution_releases, "get_settings", lambda: SimpleNamespace(execution_release=OLD))

    await execution_releases.accept_submission(db, OLD)
    assert "FOR SHARE" in str(db.scalar.call_args.args[0])
    with pytest.raises(execution_releases.ExecutionReleaseClosedError, match="Publish a new version"):
        await execution_releases.accept_submission(db, NEW)
    with pytest.raises(execution_releases.ExecutionReleaseClosedError, match="Publish a new version"):
        await execution_releases.accept_submission(db, None)

    db.scalar.return_value = NEW
    with pytest.raises(execution_releases.ExecutionReleaseClosedError, match="Reload"):
        await execution_releases.accept_submission(db, OLD)


@pytest.mark.asyncio
async def test_hosted_protocol_queue_only_delivers_committed_attempts(monkeypatch):
    settings = SimpleNamespace(execution_release=OLD)
    monkeypatch.setattr(enqueue, "get_settings", lambda: settings)
    monkeypatch.setattr(execution_releases, "get_settings", lambda: settings)
    pool = SimpleNamespace(enqueue_job=AsyncMock())
    monkeypatch.setattr(enqueue, "_get_pool", AsyncMock(return_value=pool))
    run_id = uuid4()

    await enqueue.enqueue_submitted_protocol_run(run_id)
    pool.enqueue_job.assert_not_awaited()
    await enqueue.enqueue_protocol_run(run_id)
    pool.enqueue_job.assert_awaited_once_with(
        "execute_protocol_run_task", str(run_id), _job_id=f"protocol-run:{run_id}", _queue_name=f"arq:queue:{OLD}",
    )


@pytest.mark.parametrize(
    ("planning", "attempts", "queued"),
    [(1, 0, False), (0, 1, False), (0, 0, True), (0, 0, False)],
)
@pytest.mark.asyncio
async def test_retirement_waits_for_planning_execution_and_queue(monkeypatch, planning, attempts, queued):
    settings = SimpleNamespace(execution_release=OLD, redis_url="redis://localhost")
    monkeypatch.setattr(deployment, "get_settings", lambda: settings)
    monkeypatch.setattr(execution_releases, "get_settings", lambda: settings)

    async def queue_jobs(queue):
        yield b"drain_result_commands:scheduled", 0
        if queued and queue == f"arq:queue:{OLD}":
            yield b"protocol-run:pending", 0

    redis = SimpleNamespace(mget=AsyncMock(return_value=(b"healthy", b"healthy")),
                            zscan_iter=queue_jobs, aclose=AsyncMock())
    monkeypatch.setattr(deployment, "create_pool", AsyncMock(return_value=redis))
    state = SimpleNamespace(active_release=NEW, draining_release=OLD)
    db = SimpleNamespace(
        execute=AsyncMock(return_value=SimpleNamespace(one=lambda: state)),
        scalar=AsyncMock(side_effect=(planning, attempts)),
    )

    @asynccontextmanager
    async def session():
        yield db

    monkeypatch.setattr(deployment, "get_session", session)
    if planning or attempts or queued:
        with pytest.raises(ValueError, match="Release still in use"):
            await deployment.manage("retire", None)
        db.execute.assert_awaited_once()
    else:
        status = await deployment.manage("retire", None)
        assert status["active_release"] == NEW
        assert status["draining_release"] is None
        assert db.execute.await_count == 2
