"""ProtocolRun creation, lookup, and progress updates.

Mirrors Motoro's AgentRun lifecycle helpers (create_run/fail_run) --
the same "force-fail from outside, race-safe against a live executor's own
commit" idiom, since ProtocolRun has no other precedent to follow in this
codebase.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.experiment import ResearchExperiment
from asaree.models.factorial_cell import FactorialCell
from asaree.models.factorial_replicate_result import FactorialReplicateResult
from asaree.models.factorial_row_result import FactorialRowResult
from asaree.models.protocol import Protocol
from asaree.models.protocol_revision import ProtocolRevision
from asaree.models.protocol_run import ProtocolRun
from asaree.models.result_job import ResultJob
from asaree.services.design_revisions import get_current_revision
from asaree.services.experiment_versions import version_design_spec, version_measurement_plan
from asaree.services.factorial_cells import get_replicate, list_replicates
from asaree.services.measurement_engine import MeasurementEvaluation, normalize_measurement_plan
from asaree.services.measurement_migration import normalize_experiment_measurement_plan

# "limit_reached" is terminal too: a conversation that spent its consultation
# budget and could not then produce an answer is finished, not broken, and
# calling it "failed" would hide the one thing a user needs to know to fix it
# (see services.agent_messenger's budget constants).
logger = logging.getLogger(__name__)

TERMINAL_PROTOCOL_RUN_STATUSES = frozenset({"completed", "failed", "cancelled", "limit_reached"})
# Finished with a result: "Run all" skips these unless the user picks them to
# run again, so re-billing one is always a deliberate choice. limit_reached
# belongs here for the reason above -- its truncated result is an outcome.
RERUN_ON_REQUEST_STATUSES = frozenset({"completed", "limit_reached"})
# Ended without a result: "Run all" and per-row Retry pick these up again.
RETRYABLE_PROTOCOL_RUN_STATUSES = frozenset({"failed", "cancelled"})


def node_run_truncation(node_runs: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """The first agent in this run whose loop was cut off by its iteration
    ceiling (see ``protocol_execution._truncation_fields``), or ``None``.

    First rather than all: the consequence is the same whichever agent it was
    -- the replicate's numbers describe an unfinished run -- and naming one
    node is what makes the message actionable. The rest of the chain is in the
    node timeline for anyone who wants it.
    """
    for node_id, node_run in (node_runs or {}).items():
        truncation = node_run.get("truncation") if isinstance(node_run, Mapping) else None
        if isinstance(truncation, Mapping):
            return {"node_id": node_id, **dict(truncation)}
    return None


def _apply_status(run: ProtocolRun, *, status: str, error: str | None, now: datetime) -> None:
    run.status = status
    if error is not None:
        run.error = error
    if status == "running" and run.started_at is None:
        run.started_at = now
    if status in TERMINAL_PROTOCOL_RUN_STATUSES:
        run.completed_at = now


async def _finalize_unsuccessful_measurement(db: AsyncSession, run: ProtocolRun) -> None:
    if run.status not in TERMINAL_PROTOCOL_RUN_STATUSES or run.status == "completed":
        return
    try:
        # Local import avoids a module cycle: the runtime adapter records its
        # result through record_measurement_evaluation in this module.
        from asaree.services.runtime_metrics import finalize_attempt_measurement

        await finalize_attempt_measurement(db, run.id)
    except Exception:
        logger.exception("measurement_finalization_failed", extra={"protocol_run_id": str(run.id)})


async def create_protocol_run(
    db: AsyncSession,
    *,
    protocol_id: uuid.UUID,
    owner_id: uuid.UUID,
    replicate_label: str | None = None,
    factor_values: dict[str, Any] | None = None,
    replicate_result_id: uuid.UUID | None = None,
    target_node_id: str | None = None,
    design_revision_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
    row_result_id: uuid.UUID | None = None,
    dataset_row: dict[str, Any] | None = None,
    snapshot_only_row: bool = False,
    is_test_run: bool = False,
) -> ProtocolRun:
    """``replicate_label``/``factor_values``/``design_revision_id`` are set together
    only for a run created by "run all cells"
    (``services.protocol_execution.plan_cell_runs``) -- all stay ``None`` for a
    plain graph run, the existing behavior. ``design_revision_id`` pins which
    generation of the design this run's result belongs to, so a regenerate
    mid-flight can't redirect the write-back (see the model's own comment).
    ``target_node_id`` is set only for a single-node "Play" run (see
    ``ProtocolRun`` model's own comment) -- mutually exclusive with
    replicate_label/factor_values in practice, though nothing enforces that here."""
    # Imports never expose source snapshots as executable publications.
    from asaree.services.package_reconstruction import require_configured

    imported_protocol = await db.get(Protocol, protocol_id)
    if imported_protocol is not None:
        await require_configured(db, imported_protocol.experiment_id, validate_draft=protocol_revision_id is None)
    if dataset_row is not None:
        _validate_dataset_row_snapshot(dataset_row)
    row_slot: FactorialRowResult | None = None
    if row_result_id is not None:
        if (
            dataset_row is None
            or replicate_result_id is None
            or design_revision_id is None
            or protocol_revision_id is None
        ):
            raise ValueError("invalid_row_scope")
        row_slot, parent, cell = await _validate_row_attempt(
            db,
            protocol_id=protocol_id,
            owner_id=owner_id,
            row_result_id=row_result_id,
            replicate_result_id=replicate_result_id,
            replicate_label=replicate_label,
            factor_values=factor_values,
            design_revision_id=design_revision_id,
            protocol_revision_id=protocol_revision_id,
            dataset_row=dataset_row,
        )
    measurement_plan_snapshot: dict[str, Any] | None = None
    reference_values: dict[str, Any] = {}
    protocol = await db.get(Protocol, protocol_id)
    publication = await db.get(ProtocolRevision, protocol_revision_id) if protocol_revision_id else None
    from asaree.services.dataset_inputs import resolve_attempt_inputs, retain_inputs
    from asaree.services.protocol_execution import apply_factor_bindings

    if publication is not None and (
        publication.protocol_id != protocol_id or protocol is None or protocol.owner_id != owner_id
    ):
        raise ValueError("invalid_publication_scope")
    dataset_inputs = resolve_attempt_inputs(
        publication.dataset_inputs if publication is not None else None,
        apply_factor_bindings(publication.graph, factor_values or {}) if publication is not None else {},
        dataset_row=dataset_row, target_node_id=target_node_id,
    )
    if protocol is not None and protocol.experiment_id is not None:
        experiment = await db.get(ResearchExperiment, protocol.experiment_id)
        if experiment is not None:
            effective_plan = (
                experiment.locked_measurement_plan if experiment.locked_at is not None else experiment.measurement_plan
            )
            effective_design_spec = (
                experiment.locked_design_spec if experiment.locked_at is not None else experiment.design_spec
            )
            effective_design_spec = version_design_spec(publication, effective_design_spec)
            effective_plan = version_measurement_plan(publication, effective_plan)
            attempt_plan = normalize_experiment_measurement_plan(
                effective_plan,
                (effective_design_spec or {}).get("metrics"),
            )
            if attempt_plan["metrics"]:
                measurement_plan_snapshot = normalize_measurement_plan(attempt_plan)
            task_brief = experiment.task_brief if isinstance(experiment.task_brief, dict) else {}
            if publication is not None and isinstance(publication.experiment_snapshot, dict):
                task_brief = publication.experiment_snapshot.get("task_brief") or {}
            declared_references = task_brief.get("reference_values")
            if isinstance(declared_references, dict):
                reference_values = dict(declared_references)

    run = ProtocolRun(
        protocol_id=protocol_id,
        owner_id=owner_id,
        status="pending",
        is_test_run=is_test_run,
        node_runs={},
        replicate_label=None if snapshot_only_row else replicate_label,
        factor_values=None if snapshot_only_row else factor_values,
        replicate_result_id=None if snapshot_only_row else replicate_result_id,
        row_result_id=row_result_id,
        dataset_row=dataset_row,
        dataset_inputs=dataset_inputs,
        target_node_id=target_node_id,
        design_revision_id=design_revision_id,
        protocol_revision_id=protocol_revision_id,
        attempt_result=(
            {
                **(
                    {"measurement_plan_snapshot": measurement_plan_snapshot}
                    if measurement_plan_snapshot is not None
                    else {}
                ),
                **({"reference_values": reference_values} if reference_values else {}),
                **(
                    {
                        "row_provenance": {
                            "row_result_id": str(row_result_id) if row_result_id is not None else None,
                            "replicate_result_id": (
                                str(replicate_result_id) if replicate_result_id is not None else None
                            ),
                            "design_revision_id": str(design_revision_id) if design_revision_id is not None else None,
                            "protocol_revision_id": str(protocol_revision_id),
                            "dataset_row": dict(dataset_row),
                        }
                    }
                    if dataset_row is not None
                    else {}
                ),
            }
            or None
        ),
    )
    db.add(run)
    await db.flush()
    from asaree.services.skill_references import skill_projection, validate_references

    retained_graph = publication.graph if publication else protocol.graph if protocol else {}
    if skill_projection(retained_graph):
        await validate_references(db, owner_id, run_id=run.id)
    retain_inputs(db, dataset_inputs, run_id=run.id)
    if row_slot is not None:
        row_slot.run_id = run.id
        row_slot.workspace_id = None
        row_slot.metric_values = None
        row_slot.artifacts = None
        await db.flush()
        await db.refresh(run)
        return run
    if replicate_result_id is not None:
        # A planned run is a new attempt for this stable replicate slot. Its
        # result projection must immediately become "latest attempt only" --
        # no old score/output may survive a pending, failed, or cancelled
        # replacement attempt. The immutable old values belong on that old
        # ProtocolRun.attempt_result instead.
        replicate = await db.get(FactorialReplicateResult, replicate_result_id)
        if replicate is not None:
            # Legacy/current projections may predate attempt_result. Snapshot
            # their last values before replacing the slot so a manual rerun
            # never erases inspectable history.
            if replicate.run_id is not None:
                previous_run = await get_protocol_run(db, replicate.run_id)
                if previous_run is not None:
                    snapshot = dict(previous_run.attempt_result or {})
                    if "metric_values" not in snapshot and isinstance(replicate.metric_values, dict):
                        snapshot["metric_values"] = dict(replicate.metric_values)
                    evaluation = (replicate.artifacts or {}).get("metric_evaluation")
                    if "metric_evaluation" not in snapshot and isinstance(evaluation, dict):
                        snapshot["metric_evaluation"] = dict(evaluation)
                    previous_run.attempt_result = snapshot or None
            replicate.run_id = run.id
            replicate.workspace_id = None
            replicate.metric_values = None
            replicate.artifacts = None
            await db.flush()
    await db.refresh(run)
    return run


def _validate_dataset_row_snapshot(snapshot: dict[str, Any]) -> None:
    import re

    if not isinstance(snapshot, dict) or set(snapshot) != {
        "dataset_id",
        "raw_sha256",
        "row_index",
        "columns",
        "values",
    }:
        raise ValueError("invalid_dataset_row_snapshot")
    try:
        uuid.UUID(snapshot["dataset_id"])
    except (ValueError, TypeError, AttributeError) as exc:
        raise ValueError("invalid_dataset_row_snapshot") from exc
    if (
        not isinstance(snapshot["dataset_id"], str)
        or not isinstance(snapshot["raw_sha256"], str)
        or re.fullmatch(r"[0-9a-f]{64}", snapshot["raw_sha256"]) is None
        or isinstance(snapshot["row_index"], bool)
        or not isinstance(snapshot["row_index"], int)
        or snapshot["row_index"] < 0
        or not isinstance(snapshot["columns"], list)
        or not snapshot["columns"]
        or any(not isinstance(column, str) or not column for column in snapshot["columns"])
        or len(set(snapshot["columns"])) != len(snapshot["columns"])
        or not isinstance(snapshot["values"], dict)
        or set(snapshot["values"]) != set(snapshot["columns"])
        or any(not isinstance(value, str) for value in snapshot["values"].values())
    ):
        raise ValueError("invalid_dataset_row_snapshot")


async def _validate_row_attempt(
    db: AsyncSession,
    *,
    protocol_id: uuid.UUID,
    owner_id: uuid.UUID,
    row_result_id: uuid.UUID,
    replicate_result_id: uuid.UUID,
    replicate_label: str | None,
    factor_values: dict[str, Any] | None,
    design_revision_id: uuid.UUID,
    protocol_revision_id: uuid.UUID,
    dataset_row: dict[str, Any],
) -> tuple[FactorialRowResult, FactorialReplicateResult, FactorialCell]:
    statement = (
        select(FactorialRowResult, FactorialReplicateResult, FactorialCell)
        .join(FactorialReplicateResult, FactorialReplicateResult.id == FactorialRowResult.replicate_result_id)
        .join(FactorialCell, FactorialCell.id == FactorialReplicateResult.cell_id)
        .where(FactorialRowResult.id == row_result_id)
    )
    result = (await db.execute(statement)).one_or_none()
    if result is None:
        raise ValueError("invalid_row_scope")
    slot, parent, cell = result
    current = await get_current_revision(db, cell.experiment_id)
    revision = await db.get(ProtocolRevision, protocol_revision_id)
    protocol = await db.get(Protocol, protocol_id)
    experiment = await db.get(ResearchExperiment, cell.experiment_id)
    if (
        cell.design_revision_id != design_revision_id
        or current is None
        or current.id != design_revision_id
        or parent.id != replicate_result_id
        or parent.replicate_label != replicate_label
        or dict(cell.factor_values or {}) != dict(factor_values or {})
        or slot.protocol_revision_id != protocol_revision_id
        or slot.dataset_id != uuid.UUID(dataset_row["dataset_id"])
        or slot.raw_sha256 != dataset_row["raw_sha256"]
        or slot.row_index != dataset_row["row_index"]
        or revision is None
        or revision.protocol_id != protocol_id
        or protocol is None
        or protocol.experiment_id != cell.experiment_id
        or protocol.owner_id != owner_id
        or experiment is None
        or experiment.owner_id != owner_id
    ):
        raise ValueError("invalid_row_scope")
    return slot, parent, cell


async def create_test_run(
    db: AsyncSession,
    *,
    protocol_id: uuid.UUID,
    owner_id: uuid.UUID,
    protocol_revision_id: uuid.UUID,
    dataset_row: dict[str, Any] | None = None,
    factor_values: dict[str, Any] | None = None,
) -> ProtocolRun:
    """Create the experiment's next canvas validation attempt.

    The pointer changes before the obsolete row is removed, so a replacement
    can never leave the experiment with no current Test Run.
    """
    protocol = await db.get(Protocol, protocol_id)
    if protocol is None or protocol.experiment_id is None:
        raise ValueError("Test Runs require a protocol linked to an experiment")
    # Serialize replacement per experiment. Without this row lock, two starts
    # could both observe the same old pointer and leave one obsolete Test Run.
    experiment = (
        await db.execute(
            select(ResearchExperiment).where(ResearchExperiment.id == protocol.experiment_id).with_for_update()
        )
    ).scalar_one_or_none()
    if experiment is None:
        raise ValueError("Test Runs require an existing experiment")
    previous_id = experiment.latest_test_run_id
    run = await create_protocol_run(
        db,
        protocol_id=protocol_id,
        owner_id=owner_id,
        protocol_revision_id=protocol_revision_id,
        dataset_row=dataset_row,
        is_test_run=True,
        factor_values=factor_values,
    )
    experiment.latest_test_run_id = run.id
    await db.flush()
    if previous_id is not None and previous_id != run.id:
        previous = await db.get(ProtocolRun, previous_id)
        if previous is not None and previous.is_test_run:
            await db.delete(previous)
    await db.flush()
    return run


async def has_active_runs(db: AsyncSession, experiment_id: uuid.UUID) -> bool:
    """Whether anything is running, or confirmed to run, for this experiment.

    Includes Test Runs and single-node previews, since they cost money too. A
    confirmed batch counts before its worker has created every run; a batch
    preview nobody confirmed does not."""
    active_run = (
        select(ProtocolRun.id)
        .join(Protocol, ProtocolRun.protocol_id == Protocol.id)
        .where(
            Protocol.experiment_id == experiment_id,
            ProtocolRun.status.not_in(TERMINAL_PROTOCOL_RUN_STATUSES),
        )
    )
    confirmed_batch = select(ResultJob.id).where(
        ResultJob.experiment_id == experiment_id, ResultJob.kind == "plan", ResultJob.status == "queued"
    )
    return bool(await db.scalar(select(or_(active_run.exists(), confirmed_batch.exists()))))


async def get_protocol_run(db: AsyncSession, protocol_run_id: uuid.UUID) -> ProtocolRun | None:
    return (await db.execute(select(ProtocolRun).where(ProtocolRun.id == protocol_run_id))).scalar_one_or_none()


async def get_cancel_requested_at(db: AsyncSession, protocol_run_id: uuid.UUID) -> datetime | None:
    """Single-column read, not a full get_protocol_run -- this is polled
    every ~1.5s for the duration of a live agent run (see
    services.protocol_execution._monitor_protocol_run) to detect a Stop click
    fast enough to interrupt mid-agent via Motoro's own cancel_event,
    not just at run_protocol's own between-nodes check. Fetching the whole
    row (and deserializing node_runs' JSONB) on that cadence would be pure
    waste -- this reads nothing else."""
    return (
        await db.execute(select(ProtocolRun.cancel_requested_at).where(ProtocolRun.id == protocol_run_id))
    ).scalar_one_or_none()


async def touch_protocol_run_heartbeat(db: AsyncSession, protocol_run_id: uuid.UUID) -> None:
    """Refresh liveness without loading or rewriting the run's JSON documents."""
    await db.execute(
        update(ProtocolRun)
        .where(ProtocolRun.id == protocol_run_id, ProtocolRun.status.not_in(TERMINAL_PROTOCOL_RUN_STATUSES))
        .values(last_heartbeat_at=datetime.now(UTC))
    )


async def list_protocol_runs(db: AsyncSession, *, protocol_id: uuid.UUID) -> Sequence[ProtocolRun]:
    return (
        (
            await db.execute(
                select(ProtocolRun)
                .where(ProtocolRun.protocol_id == protocol_id, ProtocolRun.is_test_run.is_(False))
                .order_by(ProtocolRun.created_at.desc())
            )
        )
        .scalars()
        .all()
    )


async def list_stale_protocol_runs(
    db: AsyncSession, *, running_cutoff: datetime, pending_cutoff: datetime
) -> Sequence[ProtocolRun]:
    """Non-terminal runs that have shown no sign of life for long enough to
    call their worker dead.

    The backstop for a run whose worker died mid-flight, or whose task was
    cancelled somewhere it could not record why (``worker.tasks`` makes a
    best-effort attempt, but a hard kill or a lost DB connection defeats it).
    Without this nothing ever reconciled ``protocol_runs`` -- ``check_stale_runs``
    only covered Motoro's agent ``Run``s -- so a run interrupted early enough
    sat at "pending" forever, indistinguishable from one never picked up.

    ``pending`` is included, not just ``running``, because a run cancelled
    before its first status write never leaves "pending" -- that is exactly the
    case that stranded rows. It gets its own, far more generous cutoff: a
    pending run with no heartbeat is equally consistent with "queued behind
    max_jobs, waiting its turn", and failing those would be worse than the bug.
    (A precise version would ask arq whether the job is still in Redis; that
    couples this to the queue's internals, and the timing here only decides how
    long a genuinely dead row lingers.)

    Both arms key on ``last_heartbeat_at`` where there is one (written by every
    ``set_status``/``update_node_run``), falling back to ``created_at``.
    """
    last_seen = func.coalesce(ProtocolRun.last_heartbeat_at, ProtocolRun.created_at)
    return (
        (
            await db.execute(
                select(ProtocolRun)
                .where(
                    or_(
                        and_(ProtocolRun.status.in_(("running", "finalizing")), last_seen < running_cutoff),
                        and_(ProtocolRun.status == "pending", last_seen < pending_cutoff),
                    )
                )
                .order_by(ProtocolRun.created_at)
            )
        )
        .scalars()
        .all()
    )


async def set_status(
    db: AsyncSession, protocol_run_id: uuid.UUID, *, status: str, error: str | None = None
) -> ProtocolRun | None:
    run = (
        await db.execute(
            select(ProtocolRun)
            .where(ProtocolRun.id == protocol_run_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if run is None:
        return None
    if run.status in TERMINAL_PROTOCOL_RUN_STATUSES:
        return run
    now = datetime.now(UTC)
    _apply_status(run, status=status, error=error, now=now)
    attempt_result = dict(run.attempt_result or {})
    if status == "finalizing":
        attempt_result.setdefault("task_completed_at", now.isoformat())
        attempt_result.setdefault("evaluation_started_at", now.isoformat())
    if status in TERMINAL_PROTOCOL_RUN_STATUSES:
        attempt_result.setdefault("task_completed_at", now.isoformat())
        if "measurement" not in attempt_result:
            attempt_result.setdefault("evaluation_started_at", now.isoformat())
    run.attempt_result = attempt_result or None
    run.last_heartbeat_at = now
    await db.flush()
    await db.refresh(run)
    await _finalize_unsuccessful_measurement(db, run)
    return run


async def update_node_run(
    db: AsyncSession, protocol_run_id: uuid.UUID, node_id: str, patch: dict[str, Any]
) -> ProtocolRun | None:
    """Shallow-merge *patch* into ``node_runs[node_id]`` -- the same
    read-modify-write idiom ``upsert_replicate`` uses for its JSONB columns, one
    level deeper (merging into one key of the blob, not the blob itself).

    The row is locked for the merge: a supervisor's parallel workers each write
    their own key concurrently, and an unlocked read-modify-write let one
    worker's stale snapshot overwrite a sibling's finished status."""
    run = (
        await db.execute(
            select(ProtocolRun)
            .where(ProtocolRun.id == protocol_run_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if run is None:
        return None
    node_runs = dict(run.node_runs or {})
    node_runs[node_id] = {**node_runs.get(node_id, {}), **patch}
    run.node_runs = node_runs
    run.last_heartbeat_at = datetime.now(UTC)
    await db.flush()
    await db.refresh(run)
    return run


async def update_conversation(
    db: AsyncSession, protocol_run_id: uuid.UUID, conversation: dict[str, Any]
) -> ProtocolRun | None:
    """Checkpoint the whole transcript as one document.

    Assigned whole rather than merged: the messenger holds the authoritative
    in-memory copy for the life of the run and appends to it, so a partial
    merge here could only ever reorder what it already knows. Called before a
    peer is allowed to execute and again after it replies, which is what makes
    a worker retry able to see exactly how far the conversation got.
    """
    run = await get_protocol_run(db, protocol_run_id)
    if run is None:
        return None
    run.conversation = conversation
    run.last_heartbeat_at = datetime.now(UTC)
    await db.flush()
    await db.refresh(run)
    return run


async def update_attempt_result(
    db: AsyncSession, protocol_run_id: uuid.UUID, *, fields: dict[str, Any]
) -> ProtocolRun | None:
    """Replace named immutable-result facets for one execution attempt.

    ``metric_values`` is deliberately assigned as a whole, never merged with
    an earlier attempt's values.  Other callers may add independently named
    result facets without overwriting the stored node timeline.
    """
    run = (
        await db.execute(
            select(ProtocolRun)
            .where(ProtocolRun.id == protocol_run_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if run is None:
        return None
    result = dict(run.attempt_result or {})
    if "measurement" in result and any(
        key in fields
        for key in (
            "measurement",
            "metric_values",
            "row_provenance",
            "metric_evaluation",
            "evaluation_summary",
            "evaluation_claimed_at",
            "task_completed_at",
            "evaluation_started_at",
            "evaluation_completed_at",
            "evaluation_state",
        )
    ):
        raise ValueError("immutable_attempt_result")
    result.update(fields)
    run.attempt_result = result
    await db.flush()
    await db.refresh(run)
    return run


@dataclass(frozen=True)
class MeasurementSubject:
    """Stable identity and current result projection for one attempt."""

    subject_id: str
    replicate: FactorialReplicateResult | None = None
    row: FactorialRowResult | None = None
    is_current: bool = False


def measurement_subject_id(run: ProtocolRun) -> str:
    """The MeasurementEvaluation ``replicate_id`` compatibility field's subject."""
    attempt_result = run.attempt_result if isinstance(run.attempt_result, Mapping) else {}
    provenance = attempt_result.get("row_provenance")
    row_id = run.row_result_id or (provenance.get("row_result_id") if isinstance(provenance, Mapping) else None)
    return str(row_id or run.replicate_result_id or run.id)


async def resolve_measurement_subject(
    db: AsyncSession,
    run: ProtocolRun,
    *,
    experiment_id: uuid.UUID,
) -> MeasurementSubject:
    """Resolve the row slot or whole-dataset replicate projection for an attempt."""
    if run.row_result_id is not None:
        if run.replicate_result_id is None or run.replicate_label is None:
            raise ValueError("measurement evaluation row is outside the run's design scope")
        replicate = await get_replicate(
            db,
            experiment_id=experiment_id,
            replicate_label=run.replicate_label,
            revision_id=run.design_revision_id,
        )
        row = await db.get(FactorialRowResult, run.row_result_id)
        if (
            replicate is None
            or replicate.id != run.replicate_result_id
            or row is None
            or row.replicate_result_id != replicate.id
            or row.protocol_revision_id != run.protocol_revision_id
        ):
            raise ValueError("measurement evaluation row is outside the run's design scope")
        return MeasurementSubject(
            subject_id=str(row.id),
            row=row,
            is_current=row.run_id == run.id,
        )

    if run.replicate_result_id is None:
        # Preview snapshot-only runs intentionally have no durable result slot.
        return MeasurementSubject(subject_id=str(run.id))
    if run.replicate_label is None:
        raise ValueError("measurement evaluation run is not scoped to an experiment replicate")
    replicate = await get_replicate(
        db,
        experiment_id=experiment_id,
        replicate_label=run.replicate_label,
        revision_id=run.design_revision_id,
    )
    if replicate is None or replicate.id != run.replicate_result_id:
        raise ValueError("measurement evaluation replicate is outside the run's design scope")
    return MeasurementSubject(
        subject_id=str(replicate.id),
        replicate=replicate,
        is_current=replicate.run_id == run.id,
    )


async def record_measurement_evaluation(
    db: AsyncSession,
    protocol_run_id: uuid.UUID,
    evaluation: MeasurementEvaluation,
    *,
    required_metric_id: str | None = None,  # Accepted from old callers; never gates valid observations.
) -> ProtocolRun | None:
    """Freeze one engine result on its attempt and update only its current projection.

    A later attempt writes its own ``ProtocolRun.attempt_result`` and may replace
    the current row or replicate projection, but it never edits this attempt's document.
    """
    run = (
        await db.execute(
            select(ProtocolRun)
            .where(ProtocolRun.id == protocol_run_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if run is None:
        return None
    if evaluation.attempt_id != str(run.id):
        raise ValueError("measurement evaluation attempt does not match the protocol run")
    expected_subject_id = measurement_subject_id(run)
    if evaluation.replicate_id != expected_subject_id:
        raise ValueError("measurement evaluation replicate does not match the protocol run")

    attempt_result = dict(run.attempt_result or {})
    if "measurement" in attempt_result:
        raise ValueError("immutable_attempt_result")
    document = evaluation.to_document()
    attempt_result["measurement"] = document
    attempt_result["evaluation_completed_at"] = datetime.now(UTC).isoformat()
    measured_values = {
        observation.metric_name: observation.value
        for observation in evaluation.observations
        if observation.status == "measured" and observation.producer.kind != "runtime"
    }
    if measured_values:
        attempt_result["metric_values"] = {
            **(attempt_result.get("metric_values") or {}),
            **measured_values,
        }
    run.attempt_result = attempt_result

    # Canvas Test Runs and per-node Play runs retain the immutable measurement
    # document on the run itself; neither projects into a factorial replicate.
    if run.is_test_run or run.target_node_id is not None or (
        run.dataset_row is not None and run.row_result_id is None
        and run.replicate_result_id is None
        and not (attempt_result.get("row_provenance") or {}).get("row_result_id")
    ):
        await db.flush()
        await db.refresh(run)
        return run

    protocol = await db.get(Protocol, run.protocol_id)
    if protocol is None or protocol.experiment_id is None:
        raise ValueError("measurement evaluation run is not scoped to an experiment")
    if (
        run.row_result_id is None
        and run.replicate_result_id is None
        and run.dataset_row is None
    ):
        raise ValueError("measurement evaluation run is not scoped to an experiment replicate")
    attempt_provenance = attempt_result.get("row_provenance")
    is_row_execution = (
        run.row_result_id is not None
        or run.dataset_row is not None
        or isinstance(attempt_provenance, Mapping)
    )
    if is_row_execution:
        # A deleted or superseded row slot does not invalidate this run's own
        # immutable facts. Projection authorization happens atomically below.
        if not isinstance(attempt_provenance, Mapping):
            raise ValueError("measurement evaluation row is outside the run's design scope")
        provenance_row_id = attempt_provenance.get("row_result_id")
        if not isinstance(provenance_row_id, str):
            raise ValueError("measurement evaluation row is outside the run's design scope")
        if run.row_result_id is not None and provenance_row_id != str(run.row_result_id):
            raise ValueError("measurement evaluation row is outside the run's design scope")
        subject = MeasurementSubject(subject_id=provenance_row_id)
    else:
        subject = await resolve_measurement_subject(db, run, experiment_id=protocol.experiment_id)
    if not is_row_execution and subject.row is None and subject.replicate is None:
        await db.flush()
        await db.refresh(run)
        return run
    if is_row_execution and run.row_result_id is None:
        # The row FK uses SET NULL when its slot is deleted. Its provenance
        # still proves this attempt was row-scoped, so retain its facts without
        # ever redirecting projection to the parent replicate.
        await db.flush()
        await db.refresh(run)
        return run
    if is_row_execution:
        from asaree.services.factorial_row_results import project_row_attempt

        projection: dict[str, Any] = {"artifacts": {"measurement": evaluation.to_document()}}
        # Keep observed values on the immutable attempt even when execution
        # did not finish, but only a completed, non-truncated row execution is
        # eligible for the latest scored projection.
        if (
            run.status == "completed"
            and measured_values
            and node_run_truncation(run.node_runs) is None
        ):
            projection["metric_values"] = measured_values
        await project_row_attempt(db, row_result_id=run.row_result_id, run_id=run.id, fields=projection)
    elif subject.replicate is not None and subject.is_current:
        replicate = subject.replicate
        artifacts = dict(replicate.artifacts or {})
        artifacts["measurement"] = evaluation.to_document()
        replicate.artifacts = artifacts
        # A replicate whose agent was cut off by its iteration ceiling is NOT
        # scored: the metrics are real measurements of an unfinished run, and
        # projecting them would let a cell read "3/3 scored" when all three
        # agents stopped mid-work. "Scored" is `metric_values` being set --
        # one predicate, read by the cell accents, the design-history counts,
        # and the factorial analysis alike -- so withholding the projection is
        # what excludes it from every one of them at once.
        #
        # The numbers are not lost: `attempt_result["metric_values"]` above and
        # `artifacts["measurement"]` here both keep the full document, so the
        # run stays inspectable and a re-run at a workable cap scores normally.
        if measured_values and node_run_truncation(run.node_runs) is None:
            replicate.metric_values = {**(replicate.metric_values or {}), **measured_values}
    await db.flush()
    await db.refresh(run)
    return run


async def is_current_replicate_attempt(db: AsyncSession, protocol_run_id: uuid.UUID) -> bool:
    """Whether this run still owns its replicate slot's latest projection."""
    run = await get_protocol_run(db, protocol_run_id)
    if run is None or run.replicate_result_id is None:
        return False
    replicate = await db.get(FactorialReplicateResult, run.replicate_result_id)
    return replicate is not None and replicate.run_id == run.id


async def request_protocol_run_cancellation(db: AsyncSession, protocol_run_id: uuid.UUID) -> ProtocolRun | None:
    """Cancel a queued run now, or flag an executing run for safe interruption.

    A pending run has no executor to observe ``cancel_requested_at``; leaving
    it pending makes Stop appear inert while it waits behind the worker queue.
    A running/finalizing run instead keeps the flag-only behavior so its
    executor can retain work already completed before it reaches a safe stop.
    """
    run = await get_protocol_run(db, protocol_run_id)
    if run is None or run.status in TERMINAL_PROTOCOL_RUN_STATUSES:
        return run
    run.cancel_requested_at = datetime.now(UTC)
    if run.status == "pending":
        # The enqueued ARQ message may still be delivered later. Its task
        # guard treats this terminal status as non-actionable and skips it.
        return await set_status(db, protocol_run_id, status="cancelled")
    await db.flush()
    await db.refresh(run)
    return run


async def fail_protocol_run(db: AsyncSession, protocol_run_id: uuid.UUID, *, error: str) -> ProtocolRun | None:
    """Force-fail a non-terminal run from outside the executor -- a no-op if
    already terminal, race-safe against a slow-but-live executor's own
    completion commit (mirrors Motoro's ``fail_run``)."""
    run = await get_protocol_run(db, protocol_run_id)
    if run is None or run.status in TERMINAL_PROTOCOL_RUN_STATUSES:
        return run
    _apply_status(run, status="failed", error=error, now=datetime.now(UTC))
    await db.flush()
    await db.refresh(run)
    await _finalize_unsuccessful_measurement(db, run)
    return run


@dataclass
class ExperimentTrial:
    """One row of the Runs tab's trial list -- "trial" means one replicate,
    not "ProtocolRun": a replicate that's never been run is still a trial
    (status "not_started"), which a query
    scoped to ProtocolRun rows alone would miss entirely."""

    replicate_label: str
    factor_values: dict[str, Any]
    metric_values: dict[str, Any]
    status: str  # "not_started" | "pending" | "running" | "finalizing" | "completed" | "failed"
    run_id: uuid.UUID | None
    # The run used an older immutable published canvas revision than the
    # protocol's current one. This is derived on read, preserving the run's
    # actual lifecycle status and history rather than mutating either.
    obsolete: bool
    # An agent in this replicate's run was cut off by its iteration ceiling, so
    # the run finished without finishing its work and its measurements were
    # deliberately not projected onto the replicate (see
    # ``record_measurement_evaluation``). Derived on read from the marker the
    # run left in ``artifacts``, the same way ``obsolete`` is derived rather
    # than stored: a row that is `completed` and unscored is otherwise
    # inexplicable.
    truncated: bool
    error: str | None
    updated_at: datetime


async def list_experiment_trials(
    db: AsyncSession,
    *,
    experiment_id: uuid.UUID,
    revision_id: uuid.UUID | None = None,
    replicate_ids: set[uuid.UUID] | None = None,
) -> list[ExperimentTrial]:
    """Every cell of *experiment_id*'s current design (or of *revision_id*,
    to inspect a superseded one), cross-referenced with its most recent run
    (``FactorialReplicateResult.run_id`` is kept pointing at the latest
    ``ProtocolRun`` that touched the cell -- see ``run_protocol``'s pre-write
    in services.protocol_execution) for status/error/timestamp. A cell can be
    scored without ever having gone through a ProtocolRun at all (e.g.
    upserted directly by a notebook) -- such a cell has no run_id but real
    metric_values, and is reported "completed" rather than "not_started".

    Goes through ``factorial_cells.list_replicates`` rather than querying
    ``FactorialReplicateResult`` without joining its cell: that query would also
    return every superseded design's cells, which is exactly what design
    revisions exist to keep out of the current view."""
    replicates = await list_replicates(
        db, experiment_id=experiment_id, revision_id=revision_id, replicate_ids=replicate_ids
    )
    run_ids = [replicate.run_id for replicate in replicates if replicate.run_id is not None]
    runs_by_id: dict[uuid.UUID, ProtocolRun] = {}
    if run_ids:
        result = await db.execute(select(ProtocolRun).where(ProtocolRun.id.in_(run_ids)))
        runs_by_id = {r.id: r for r in result.scalars().all()}

    protocol_ids = {run.protocol_id for run in runs_by_id.values()}
    # Keep the publication timestamp too.  Every new cell run pins its
    # revision, but pre-revision records have no such ID.  For those legacy
    # records we can still safely tell that a later canvas publication made
    # the result stale by comparing the run's creation time to the current
    # published revision's timestamp.
    current_revisions: dict[uuid.UUID, tuple[uuid.UUID | None, datetime | None]] = {}
    versioned_protocols: set[uuid.UUID] = set()
    if protocol_ids:
        result = await db.execute(
            select(Protocol.id, Protocol.published_revision_id, ProtocolRevision.published_at,
                   ProtocolRevision.experiment_snapshot)
            .outerjoin(ProtocolRevision, Protocol.published_revision_id == ProtocolRevision.id)
            .where(Protocol.id.in_(protocol_ids))
        )
        rows = result.all()
        current_revisions = {
            protocol_id: (revision_id, published_at)
            for protocol_id, revision_id, published_at, _ in rows
        }
        versioned_protocols = {protocol_id for protocol_id, _, _, snapshot in rows if snapshot is not None}

    trials = []
    for replicate in replicates:
        run = runs_by_id.get(replicate.run_id) if replicate.run_id else None
        current_revision = current_revisions.get(run.protocol_id) if run is not None else None
        current_revision_id, published_at = current_revision or (None, None)
        obsolete = (
            run is not None
            and current_revision_id is not None
            and (
                # Normal case: a run explicitly records the immutable canvas it
                # executed against.
                (run.protocol_revision_id is not None and run.protocol_revision_id != current_revision_id)
                # Compatibility case: rows made before that provenance column was
                # populated.  A current canvas published after the run began is
                # necessarily a newer version than the one it could have used.
                or (run.protocol_revision_id is None and published_at is not None and run.created_at < published_at)
            )
        )
        prior_version = bool(run and run.protocol_id in versioned_protocols and obsolete)
        if prior_version:
            # Earlier executions are inspected under their experiment version.
            run = None
            obsolete = False
        if run is not None:
            status = run.status
            error = run.error
            updated_at = run.updated_at
        elif replicate.metric_values and not prior_version:
            status, error, updated_at = "completed", None, replicate.updated_at
        else:
            status, error, updated_at = "not_started", None, replicate.updated_at
        trials.append(
            ExperimentTrial(
                replicate_label=replicate.replicate_label,
                factor_values=replicate.factor_values or {},
                metric_values={} if prior_version else replicate.metric_values or {},
                status=status,
                run_id=run.id if run is not None else None,
                obsolete=obsolete,
                truncated=not prior_version and bool((replicate.artifacts or {}).get("truncation")),
                error=error,
                updated_at=updated_at,
            )
        )
    return trials
