"""Permanent deletion removes everything the experiment owned, and only that."""

from __future__ import annotations

import os
import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from motoro.models import database as core_database
from motoro.runner import create_agent, create_run, delete_agent, get_agent, get_run
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from asaree.models.dataset import RegisteredDataset
from asaree.models.dataset_workspace_event import DatasetWorkspaceEvent, WorkspaceEventType
from asaree.models.experiment import ResearchExperiment
from asaree.models.experiment_cleanup import ExperimentCleanup
from asaree.models.experiment_dataset import ExperimentDataset
from asaree.models.experiment_design_revision import ExperimentDesignRevision
from asaree.models.factorial_cell import FactorialCell
from asaree.models.factorial_replicate_result import FactorialReplicateResult
from asaree.models.protocol import Protocol
from asaree.models.protocol_revision import ProtocolRevision
from asaree.models.protocol_run import ProtocolRun
from asaree.models.result_job import ResultJob
from asaree.services import experiment_cleanup
from asaree.services.experiments import create_experiment
from asaree.services.protocols import create_protocol
from tests.test_experiment_archive import Context, context  # noqa: F401 -- shared fixture


async def _populate(context: Context) -> SimpleNamespace:  # noqa: F811
    """A published experiment with a generated design, one scored run and a dataset."""
    experiment, protocol = context.experiment, context.protocol
    url = f"/experiments/{experiment.id}"
    spec = {"factors": [{"name": "x", "levels": ["a", "b"]}], "replicates": 1}
    assert (await context.client.patch(url, json={"design_spec": spec})).status_code == 200
    assert (await context.client.post(f"{url}/generate-design")).status_code == 200
    async with context.sessions.begin() as db:
        design_id = await db.scalar(
            select(ExperimentDesignRevision.id).where(ExperimentDesignRevision.experiment_id == experiment.id)
        )
        version = await db.scalar(select(ProtocolRevision).where(ProtocolRevision.protocol_id == protocol.id))
        version.design_revision_id = design_id
        replicate = await db.scalar(
            select(FactorialReplicateResult)
            .join(FactorialCell)
            .where(FactorialCell.experiment_id == experiment.id)
            .limit(1)
        )
        replicate.metric_values = {"quality": 1}
        run = context.run(
            status="completed", protocol_revision_id=version.id, design_revision_id=design_id,
            replicate_result_id=replicate.id,
        )
        dataset = RegisteredDataset(name=f"deletion-{uuid.uuid4()}", owner_id=experiment.owner_id)
        db.add_all([run, dataset])
        await db.flush()
        db.add(ExperimentDataset(experiment_id=experiment.id, dataset_id=dataset.id, position=0))
        for workspace_id in (f"{experiment.id}/a", f"_protocol_runs/{run.id}/agent", f"{uuid.uuid4()}/a"):
            db.add(DatasetWorkspaceEvent(
                dataset_id=dataset.id, workspace_id=workspace_id, stage="raw", event_type=WorkspaceEventType.ACCEPTED
            ))
        export = ResultJob(
            owner_id=experiment.owner_id, experiment_id=experiment.id, protocol_id=protocol.id, kind="export",
            status="completed", request_key=uuid.uuid4().hex, params={}, progress={},
        )
        db.add(export)
    return SimpleNamespace(run_id=run.id, dataset_id=dataset.id, design_id=design_id, export_id=export.id)


async def test_delete_requires_an_archived_experiment_without_active_runs(context: Context) -> None:  # noqa: F811
    url = f"/experiments/{context.experiment.id}"
    response = await context.client.delete(url)
    assert (response.status_code, response.json()["detail"]) == (
        409, "Archive this experiment before deleting it permanently."
    )
    assert (await context.archive()).status_code == 200
    await context.add(context.run(status="running"))
    response = await context.client.delete(url)
    assert (response.status_code, response.json()["detail"]) == (
        409, "Stop or finish active runs before deleting this experiment."
    )
    assert (await context.client.get(url)).status_code == 200


async def test_delete_removes_a_published_experiment_but_keeps_its_dataset(context: Context) -> None:  # noqa: F811
    ids = await _populate(context)
    url = f"/experiments/{context.experiment.id}"
    assert (await context.archive()).status_code == 200
    impact = await context.client.get(f"{url}/deletion-impact")
    assert impact.json() == {"version_count": 1, "run_count": 1, "result_count": 1}

    assert (await context.client.delete(url)).status_code == 204
    assert (await context.client.get(url)).status_code == 404
    async with context.sessions.begin() as db:
        for model, column, value in [
            (ResearchExperiment, ResearchExperiment.id, context.experiment.id),
            (Protocol, Protocol.id, context.protocol.id),
            (ProtocolRevision, ProtocolRevision.protocol_id, context.protocol.id),
            (ProtocolRun, ProtocolRun.id, ids.run_id),
            (FactorialCell, FactorialCell.experiment_id, context.experiment.id),
            (ResultJob, ResultJob.id, ids.export_id),
        ]:
            assert await db.scalar(select(func.count()).select_from(model).where(column == value)) == 0, model
        events = select(func.count()).select_from(DatasetWorkspaceEvent)
        assert await db.scalar(events.where(DatasetWorkspaceEvent.dataset_id == ids.dataset_id)) == 1
        cleanup = await db.scalar(
            select(ExperimentCleanup).where(ExperimentCleanup.experiment_id == context.experiment.id)
        )
        assert cleanup.targets == {
            "protocol_ids": [str(context.protocol.id)],
            "run_ids": [str(ids.run_id)],
            "export_job_ids": [str(ids.export_id)],
        }
        await db.delete(cleanup)
        await db.delete(await db.get(RegisteredDataset, ids.dataset_id))


async def test_delete_keeps_a_canvas_that_moved_to_another_experiment(context: Context) -> None:  # noqa: F811
    ids = await _populate(context)
    owner_id = context.experiment.owner_id
    async with context.sessions.begin() as db:
        other = await create_experiment(db, name=f"other-{uuid.uuid4()}", owner_id=owner_id)
        moved = await create_protocol(
            db, name=f"moved-{uuid.uuid4()}", owner_id=owner_id, experiment_id=other.id,
            graph={"nodes": [], "edges": []},
        )
        version = ProtocolRevision(
            protocol_id=moved.id, revision=1, graph=moved.graph, design_revision_id=ids.design_id,
            published_at=datetime.now(UTC),
        )
        db.add(version)
    assert (await context.archive()).status_code == 200
    assert (await context.client.delete(f"/experiments/{context.experiment.id}")).status_code == 204
    async with context.sessions.begin() as db:
        assert (await db.get(ProtocolRevision, version.id)).design_revision_id is None
        await db.delete(await db.get(Protocol, moved.id))
        await db.delete(await db.get(ResearchExperiment, other.id))
        await db.delete(await db.get(RegisteredDataset, ids.dataset_id))


async def test_cleanup_removes_agents_and_files_and_retries_after_a_failure(
    context: Context, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,  # noqa: F811
) -> None:
    core_engine = create_async_engine(os.environ["DATABASE_URL"])
    core_sessions = async_sessionmaker(core_engine, expire_on_commit=False)
    monkeypatch.setattr(core_database, "_get_session_factory", lambda: core_sessions)
    monkeypatch.setattr(experiment_cleanup, "roots", lambda: {"workspaces": tmp_path})
    monkeypatch.setattr(experiment_cleanup, "get_settings", lambda: SimpleNamespace(data_root=str(tmp_path / "old")))
    removed_exports: list[uuid.UUID] = []
    monkeypatch.setattr(experiment_cleanup, "remove_export_files", removed_exports.append)

    experiment_id, owner_id, protocol_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    run_id, export_id = uuid.uuid4(), uuid.uuid4()
    doomed = await create_agent(name=f"protocol-{protocol_id}-node", goal="x", owner_id=owner_id)
    history = await create_run(agent_id=doomed.id, user_input="hello")
    kept = await create_agent(name=f"protocol-{uuid.uuid4()}-node", goal="x", owner_id=owner_id)
    gone = [tmp_path / str(experiment_id), tmp_path / "_protocol_runs" / str(run_id),
            tmp_path / "old" / "_protocol_runs" / str(run_id)]
    stays = [tmp_path / str(uuid.uuid4()), tmp_path / "_protocol_runs" / str(uuid.uuid4())]
    for directory in gone + stays:
        directory.mkdir(parents=True)
        (directory / "state.json").write_text("{}")
    cleanup = ExperimentCleanup(experiment_id=experiment_id, owner_id=owner_id, targets={
        "protocol_ids": [str(protocol_id)], "run_ids": [str(run_id)], "export_job_ids": [str(export_id)],
    })
    await context.add(cleanup)

    remove_files = experiment_cleanup._remove_files

    def unavailable(*_args: object) -> None:
        raise OSError("disk offline")

    monkeypatch.setattr(experiment_cleanup, "_remove_files", unavailable)
    await experiment_cleanup.clean_deleted_experiment(cleanup.id)
    async with context.sessions() as db:
        assert (await db.get(ExperimentCleanup, cleanup.id)).error == "disk offline"

    monkeypatch.setattr(experiment_cleanup, "_remove_files", remove_files)
    await experiment_cleanup.clean_deleted_experiment(cleanup.id)
    async with context.sessions() as db:
        assert await db.get(ExperimentCleanup, cleanup.id) is None
    assert await get_agent(doomed.id) is None
    assert await get_run(history.id) is None
    assert await get_agent(kept.id) is not None
    assert [path.exists() for path in gone + stays] == [False, False, False, True, True]
    assert removed_exports == [export_id]
    await delete_agent(kept.id)
    await core_engine.dispose()
