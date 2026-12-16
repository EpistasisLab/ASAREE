"""Research experiment creation and lookup."""

from __future__ import annotations

import re
import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import Text, cast, delete, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.dataset_workspace_event import DatasetWorkspaceEvent
from asaree.models.experiment import ResearchExperiment
from asaree.models.experiment_cleanup import ExperimentCleanup
from asaree.models.experiment_dataset import ExperimentDataset
from asaree.models.experiment_design_revision import ExperimentDesignRevision
from asaree.models.factorial_cell import FactorialCell
from asaree.models.factorial_replicate_result import FactorialReplicateResult
from asaree.models.factorial_row_result import FactorialRowResult
from asaree.models.protocol import Protocol
from asaree.models.protocol_revision import ProtocolRevision
from asaree.models.protocol_run import ProtocolRun
from asaree.models.result_job import ResultJob
from asaree.services.measurement_engine import normalize_measurement_plan
from asaree.services.metrics import (
    applied_metric_recommendations,
    design_metrics_from_measurement_plan,
    recommended_runtime_measurements,
)
from asaree.services.skill_references import validate_references

# No "dataset_id" here any more -- an experiment's datasets are rows in
# experiment_datasets, not a column, so they're written by
# set_experiment_datasets rather than by this generic setattr path.
_SETTABLE_FIELDS = frozenset(
    {
        "name",
        "description",
        "hypothesis",
        "design_spec",
        "measurement_plan",
        "metric_recommendations",
        "archived_at",
        "locked_at",
        "locked_protocol_revision_id",
        "locked_design_spec",
        "locked_measurement_plan",
    }
)

# Placeholder-name allocation for the GUI's one-click create (no
# name/description gate, you rename on the canvas). The browser used to pick
# this name itself by scanning GET /experiments, which is unfixable from the
# client: the list it reads and the POST it then sends are two round trips, so
# any name it computes is a guess about a shared, mutable namespace. It guessed
# wrong in two distinct ways -- the list hid archived experiments while
# uq_research_experiments_owner_name still reserved their names, and a second
# tab/SDK caller could take the name in between -- and the only symptom was an
# opaque 409. Allocating here instead closes both: the read and the insert are
# one transaction, and Postgres serializes the rest.
_UNTITLED_PREFIX = "Untitled Experiment"
# A bare, un-numbered "Untitled Experiment" predates this numbering; count it as
# 1 so it is never handed out a second time.
_UNTITLED_PATTERN = re.compile(rf"^{re.escape(_UNTITLED_PREFIX)}(?: (\d+))?$")
_UNIQUE_NAME_INDEX = "uq_research_experiments_owner_name"
# Each retry means losing a race to a concurrent create for the SAME owner, so
# even two is generous; this is a backstop, not an expected path.
_ALLOCATION_ATTEMPTS = 5


class ExperimentNameAllocationError(RuntimeError):
    """Raised when :func:`create_untitled_experiment` lost the insert race
    ``_ALLOCATION_ATTEMPTS`` times in a row -- one owner would have to be
    creating experiments from five sessions at once, so treat it as a bug or a
    runaway client rather than something to handle."""


async def create_experiment(
    db: AsyncSession,
    *,
    name: str,
    owner_id: uuid.UUID,
    description: str | None = None,
    hypothesis: str | None = None,
    design_type: str = "factorial",
    task_brief: dict[str, Any] | None = None,
    design_spec: dict[str, Any] | None = None,
    measurement_plan: dict[str, Any] | None = None,
    metric_recommendations: dict[str, Any] | None = None,
    dataset_ids: Sequence[uuid.UUID] | None = None,
    identifier: uuid.UUID | None = None,
) -> ResearchExperiment:
    spec = dict(design_spec or {})
    normalized_measurement_plan = normalize_measurement_plan(measurement_plan) if measurement_plan is not None else None
    plan_is_empty = normalized_measurement_plan is None or not any(normalized_measurement_plan.values())
    if plan_is_empty:
        default_metrics, default_plan = recommended_runtime_measurements()
        declared_metrics = spec.get("metrics")
        existing_metrics = declared_metrics if isinstance(declared_metrics, list) else []
        default_keys = {metric["catalogKey"] for metric in default_metrics}
        spec["metrics"] = [
            *default_metrics,
            *[
                metric
                for metric in existing_metrics
                if not isinstance(metric, dict) or metric.get("catalogKey") not in default_keys
            ],
        ]
        normalized_measurement_plan = normalize_measurement_plan(default_plan)
        metric_recommendations = applied_metric_recommendations()
    elif design_spec is None:
        spec["metrics"] = design_metrics_from_measurement_plan(normalized_measurement_plan)
    experiment = ResearchExperiment(
        **({'id': identifier} if identifier else {}),
        name=name,
        description=description,
        hypothesis=hypothesis,
        design_type=design_type,
        task_brief=task_brief,
        design_spec=spec,
        measurement_plan=normalized_measurement_plan,
        metric_recommendations=metric_recommendations,
        owner_id=owner_id,
    )
    db.add(experiment)
    await db.flush()
    if (spec.get("factors") or []):
        await validate_references(db, owner_id, experiment_id=experiment.id)
    if dataset_ids:
        await set_experiment_datasets(db, experiment.id, dataset_ids)
    await db.refresh(experiment)
    return experiment


async def create_experiment_with_available_name(
    db: AsyncSession, *, name: str, owner_id: uuid.UUID, **fields: Any,
) -> ResearchExperiment:
    """Use the normal creation contract, retrying only a concurrent name collision."""
    from asaree.services.resource_names import available_name

    for _ in range(_ALLOCATION_ATTEMPTS):
        names = (await db.scalars(select(ResearchExperiment.name).where(
            ResearchExperiment.owner_id == owner_id))).all()
        candidate = available_name(name, names)
        try:
            async with db.begin_nested():
                return await create_experiment(db, name=candidate, owner_id=owner_id, **fields)
        except IntegrityError as exc:
            if _UNIQUE_NAME_INDEX not in str(exc.orig):
                raise
    raise ExperimentNameAllocationError('Could not allocate an available experiment name; retry creation.')


async def _next_untitled_number(db: AsyncSession, owner_id: uuid.UUID) -> int:
    """Lowest free N for this owner's ``Untitled Experiment N``.

    Deliberately does NOT filter archived rows: the unique index has no
    ``archived_at`` predicate, so an archived experiment still owns its name and
    handing it out again would 409 (and un-archiving would collide). Reserved,
    not reusable, is the consistent reading.
    """
    names = (
        (
            await db.execute(
                select(ResearchExperiment.name).where(
                    ResearchExperiment.owner_id == owner_id,
                    ResearchExperiment.name.like(f"{_UNTITLED_PREFIX}%"),
                )
            )
        )
        .scalars()
        .all()
    )
    highest = 0
    for name in names:
        match = _UNTITLED_PATTERN.match(name)
        if match is None:  # e.g. "Untitled Experiment Old" -- prefixed, but not ours to number
            continue
        highest = max(highest, int(match[1]) if match[1] else 1)
    return highest + 1


async def create_untitled_experiment(db: AsyncSession, *, owner_id: uuid.UUID, **fields: Any) -> ResearchExperiment:
    """Create an experiment under the next free placeholder name -- see the
    ``_UNTITLED_PREFIX`` comment for why the server owns this and not the GUI.

    Airtight rather than merely unlikely: the only true guard is the unique
    index itself, so this inserts optimistically and retries on the violation.
    Each attempt runs in its own SAVEPOINT so a loser rolls back just its own
    failed insert, leaving the caller's transaction (and anything it did before
    this call) intact.
    """
    for _ in range(_ALLOCATION_ATTEMPTS):
        name = f"{_UNTITLED_PREFIX} {await _next_untitled_number(db, owner_id)}"
        try:
            async with db.begin_nested():
                return await create_experiment(db, name=name, owner_id=owner_id, **fields)
        except IntegrityError as exc:
            # Only a lost name race is retryable; anything else (a bad
            # owner_id FK, say) would just fail identically five times.
            if _UNIQUE_NAME_INDEX not in str(exc.orig):
                raise
    raise ExperimentNameAllocationError(
        f"could not allocate an unused {_UNTITLED_PREFIX!r} name after {_ALLOCATION_ATTEMPTS} attempts"
    )


async def update_experiment(
    db: AsyncSession, experiment_id: uuid.UUID, *, fields: dict[str, Any]
) -> ResearchExperiment | None:
    """Set whichever fields the caller passed (an ``exclude_unset`` dump from
    the API layer) -- e.g. ``name``/``description`` from renaming an
    experiment created with a placeholder name straight from the GUI,
    ``design_spec`` (a full replacement, not a merge) from the protocol
    canvas's factor-binding UI, or ``archived_at`` (a timestamp to archive,
    ``None`` to unarchive) from the GUI's Archive/Restore action.
    Same allow-listed setattr idiom as ``services.protocols.update_protocol``.

    Datasets are NOT settable here -- they're join-table rows now, not a
    column; use :func:`set_experiment_datasets` (the API layer's PATCH handler
    calls both).
    """
    unknown = set(fields) - _SETTABLE_FIELDS
    if unknown:
        raise ValueError(f"not settable on an experiment: {sorted(unknown)}")

    experiment = await get_experiment(db, experiment_id)
    if experiment is None:
        return None
    for key, value in fields.items():
        if key == "measurement_plan" and value is not None:
            value = normalize_measurement_plan(value)
        setattr(experiment, key, value)
    await db.flush()
    if {"design_spec", "locked_design_spec"}.intersection(fields):
        await validate_references(db, experiment.owner_id, experiment_id=experiment.id)
    await db.refresh(experiment)
    return experiment


async def set_experiment_datasets(
    db: AsyncSession, experiment_id: uuid.UUID, dataset_ids: Sequence[uuid.UUID]
) -> list[uuid.UUID]:
    """Replace this experiment's whole dataset list, in the given order.

    Replacement rather than merge, matching how ``design_spec`` and
    ``Protocol.graph`` are already PATCHed: the caller (the protocol canvas)
    knows the complete set of Dataset nodes wired into the graph, so sending
    that set is both the add path and the remove path. Duplicates are dropped
    while keeping first-seen order -- two Dataset nodes naming the same
    registered dataset is a legal graph (the run de-dupes it too), just not
    two rows here.

    Ownership is NOT checked here; the API layer validates every id against
    the caller before calling this, the same split ``_validated_dataset_ids``
    already used.
    """
    ordered: list[uuid.UUID] = []
    for dataset_id in dataset_ids:
        if dataset_id not in ordered:
            ordered.append(dataset_id)

    await db.execute(delete(ExperimentDataset).where(ExperimentDataset.experiment_id == experiment_id))
    for position, dataset_id in enumerate(ordered):
        db.add(ExperimentDataset(experiment_id=experiment_id, dataset_id=dataset_id, position=position))
    await db.flush()
    return ordered


async def get_experiment_dataset_ids(db: AsyncSession, experiment_id: uuid.UUID) -> list[uuid.UUID]:
    """This experiment's datasets in canvas wiring order (see
    ``ExperimentDataset.position``); ``[]`` when none are attached."""
    return list(
        (
            await db.execute(
                select(ExperimentDataset.dataset_id)
                .where(ExperimentDataset.experiment_id == experiment_id)
                .order_by(ExperimentDataset.position)
            )
        )
        .scalars()
        .all()
    )


async def get_dataset_ids_by_experiment(
    db: AsyncSession, experiment_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, list[uuid.UUID]]:
    """The same thing for many experiments in one query -- what
    ``GET /experiments`` uses so listing N experiments doesn't cost N+1
    round trips. Experiments with no datasets are simply absent from the
    result; callers default them to ``[]``."""
    if not experiment_ids:
        return {}
    rows = (
        await db.execute(
            select(ExperimentDataset.experiment_id, ExperimentDataset.dataset_id)
            .where(ExperimentDataset.experiment_id.in_(experiment_ids))
            .order_by(ExperimentDataset.experiment_id, ExperimentDataset.position)
        )
    ).all()
    by_experiment: dict[uuid.UUID, list[uuid.UUID]] = {}
    for experiment_id, dataset_id in rows:
        by_experiment.setdefault(experiment_id, []).append(dataset_id)
    return by_experiment


async def get_experiment(db: AsyncSession, experiment_id: uuid.UUID) -> ResearchExperiment | None:
    from asaree.models.package_import import PackageImport

    return (
        await db.execute(select(ResearchExperiment).where(ResearchExperiment.id == experiment_id,
            ~select(PackageImport.id).where(PackageImport.experiment_id == ResearchExperiment.id,
                                            PackageImport.status != 'completed').exists()))
    ).scalar_one_or_none()


async def get_experiment_by_name(db: AsyncSession, name: str, *, owner_id: uuid.UUID) -> ResearchExperiment | None:
    """Fetch an owner's experiment by name, or ``None``.

    Names are unique per owner (uq_research_experiments_owner_name), not per
    installation, so this always scopes to the caller — there is no
    any-owner variant, unlike Motoro's Agent/MCPServerConfig lookups,
    since every call site here is a per-owner conflict pre-check."""
    return (
        await db.execute(
            select(ResearchExperiment).where(
                ResearchExperiment.name == name, ResearchExperiment.owner_id == owner_id
            )
        )
    ).scalar_one_or_none()


async def list_experiments(
    db: AsyncSession, *, owner_id: uuid.UUID, include_archived: bool = False
) -> Sequence[ResearchExperiment]:
    from asaree.models.package_import import PackageImport

    query = select(ResearchExperiment).where(ResearchExperiment.owner_id == owner_id,
        ~select(PackageImport.id).where(PackageImport.experiment_id == ResearchExperiment.id,
                                        PackageImport.status != 'completed').exists())
    if not include_archived:
        query = query.where(ResearchExperiment.archived_at.is_(None))
    return (await db.execute(query)).scalars().all()


async def get_deletion_impact(db: AsyncSession, experiment_id: uuid.UUID) -> dict[str, int]:
    """What deleting this experiment would destroy, for the person confirming it."""

    def scored(column: Any) -> Any:
        return (func.jsonb_typeof(column) == "object") & (column != {})

    protocols = select(Protocol.id).where(Protocol.experiment_id == experiment_id)
    replicates = (
        select(func.count())
        .select_from(FactorialReplicateResult)
        .join(FactorialCell, FactorialReplicateResult.cell_id == FactorialCell.id)
        .where(FactorialCell.experiment_id == experiment_id)
    )
    counts = (
        await db.execute(
            select(
                select(func.count())
                .select_from(ProtocolRevision)
                .where(ProtocolRevision.protocol_id.in_(protocols))
                .scalar_subquery(),
                select(func.count())
                .select_from(ProtocolRun)
                .where(ProtocolRun.protocol_id.in_(protocols))
                .scalar_subquery(),
                replicates.where(scored(FactorialReplicateResult.metric_values)).scalar_subquery(),
                replicates.join(
                    FactorialRowResult, FactorialRowResult.replicate_result_id == FactorialReplicateResult.id
                )
                .where(scored(FactorialRowResult.metric_values))
                .scalar_subquery(),
            )
        )
    ).one()
    return {"version_count": counts[0], "run_count": counts[1], "result_count": counts[2] + counts[3]}


async def delete_experiment(db: AsyncSession, experiment_id: uuid.UUID) -> bool:
    """Permanently delete the experiment with its canvas, versions, runs and results.

    Datasets, skills, personas, knowledge and connections are shared library
    items and stay. Agents and files can't join this transaction, so it records
    them for ``services.experiment_cleanup`` to remove once it commits.

    Callers make sure nothing is running first (``api.archived.require_deletable``).
    """
    experiment = await get_experiment(db, experiment_id)
    if experiment is None:
        return False
    protocol_ids = list((await db.scalars(select(Protocol.id).where(Protocol.experiment_id == experiment_id))).all())
    run_ids = list((await db.scalars(select(ProtocolRun.id).where(ProtocolRun.protocol_id.in_(protocol_ids)))).all())
    export_job_ids = await db.scalars(
        select(ResultJob.id).where(ResultJob.experiment_id == experiment_id, ResultJob.kind == "export")
    )
    db.add(
        ExperimentCleanup(
            experiment_id=experiment_id,
            owner_id=experiment.owner_id,
            targets={
                "protocol_ids": [str(identifier) for identifier in protocol_ids],
                "run_ids": [str(identifier) for identifier in run_ids],
                "export_job_ids": [str(identifier) for identifier in export_job_ids],
            },
        )
    )
    # Workspace ids are "{experiment}/{cell}" or "_protocol_runs/{run}/{agent}".
    workspace_root = func.split_part(DatasetWorkspaceEvent.workspace_id, "/", 1)
    await db.execute(
        delete(DatasetWorkspaceEvent).where(
            or_(
                workspace_root == str(experiment_id),
                (workspace_root == "_protocol_runs")
                & func.split_part(DatasetWorkspaceEvent.workspace_id, "/", 2).in_(
                    select(cast(ProtocolRun.id, Text)).where(ProtocolRun.protocol_id.in_(protocol_ids))
                ),
            )
        )
    )
    # A canvas since moved to another experiment keeps its versions, but they
    # can no longer point at the designs deleted here.
    await db.execute(
        update(ProtocolRevision)
        .where(
            ProtocolRevision.design_revision_id.in_(
                select(ExperimentDesignRevision.id).where(ExperimentDesignRevision.experiment_id == experiment_id)
            ),
            ProtocolRevision.protocol_id.not_in(protocol_ids),
        )
        .values(design_revision_id=None)
    )
    # The canvas goes first: it owns the runs and versions, and the experiment's
    # own cascade only detaches it.
    await db.execute(delete(Protocol).where(Protocol.id.in_(protocol_ids)))
    await db.execute(delete(ResearchExperiment).where(ResearchExperiment.id == experiment_id))
    return True
