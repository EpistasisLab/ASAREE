"""Research experiments, factorial cells, and replicate results.

``PUT /experiments/{id}/replicates/{replicate_label}`` is the endpoint that replaces
both of the notebook's old ``client.runs.update(mlm_run_id, metadata={...})``
calls — pre-scoring and post-scoring are just two calls to it with different
fields, merged onto the same replicate result.
"""

from __future__ import annotations

import re
import uuid
from copy import deepcopy
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

from fastapi import APIRouter, HTTPException, Response
from motoro.services import mcp_service
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.exc import IntegrityError

from asaree.api.archived import reject_archived, require_archivable, require_deletable
from asaree.deps import CurrentUser, DbSession
from asaree.services.csv_export import replicates_that_ran, replicates_to_csv, result_rows_schema, result_rows_to_csv
from asaree.services.datasets import get_dataset
from asaree.services.design_generation import DesignValidationError, generate_design_cells, get_design_impact
from asaree.services.design_revisions import (
    DesignRevisionError,
    delete_revision,
    get_revision,
    list_revision_summaries,
)
from asaree.services.experiment_artifacts import create_artifact, delete_artifact, get_artifact, list_artifacts
from asaree.services.experiment_measurements import (
    blocking_measurement_plan_issues,
    measurement_plan_issue_is_blocking,
    validate_experiment_measurement_plan,
)
from asaree.services.experiment_run_results import RunResultsProjectionError, summarize_experiment_run_results
from asaree.services.experiments import (
    create_experiment,
    create_experiment_with_available_name,
    create_untitled_experiment,
    delete_experiment,
    get_dataset_ids_by_experiment,
    get_deletion_impact,
    get_experiment,
    get_experiment_by_name,
    get_experiment_dataset_ids,
    list_experiments,
    set_experiment_datasets,
    update_experiment,
)
from asaree.services.factorial_analysis import (
    FactorialAnalysisError,
    analyze_binary_factorial,
    analyze_experiment_design,
    analyze_factorial,
)
from asaree.services.factorial_cells import get_replicate, list_replicates, summarize_cells, upsert_replicate
from asaree.services.measurement_engine import (
    ExperimentSnapshot,
    MeasurementEngine,
    MeasurementInput,
)
from asaree.services.measurement_migration import normalize_experiment_measurement_plan
from asaree.services.metrics import (
    CURRENT_RECOMMENDATION_SET_VERSION,
    normalize_design_spec,
    validate_metric_values,
)
from asaree.services.protocol_graph_schema import normalize_protocol_graph
from asaree.services.protocol_revisions import get_published_revision, is_draft_published
from asaree.services.protocol_runs import list_experiment_trials
from asaree.services.protocols import (
    create_protocol,
    generated_protocol_name,
    list_protocols,
    sync_protocol_names_to_experiment,
)
from asaree.services.runtime_metrics import NodeRuntimeMetricProducer, RuntimeMetricProducer

# For a Content-Disposition filename only -- never touches the experiment's
# own stored name, just what the browser offers to save the download as.
_UNSAFE_FILENAME_CHAR = re.compile(r"[^A-Za-z0-9._-]")

router = APIRouter(prefix="/experiments", tags=["experiments"])


class FactorSpec(BaseModel):
    name: str
    levels: list[Any]
    level_labels: list[str] | None = None


class CreateExperimentRequest(BaseModel):
    # Optional on purpose: omit it (or send blank/whitespace) and the server
    # allocates the next free "Untitled Experiment N" itself, atomically. That
    # is what the GUI's one-click create does -- a client cannot pick this name
    # safely, because reading the name list and inserting are two round trips
    # against a namespace other sessions are also writing to. See
    # services.experiments.create_untitled_experiment.
    name: str | None = None
    description: str | None = None
    design_type: str = "factorial"
    task_brief: dict[str, Any] | None = None
    factors: list[FactorSpec] | None = None
    measurement_plan: dict[str, Any] | None = None
    # Usable when the dataset is already registered before the experiment is
    # created; the notebook's own flow registers it AFTER (Step 2 follows
    # Step 1), so it attaches this later via PATCH instead — see
    # UpdateExperimentRequest. ``dataset_ids`` is the real field;
    # ``dataset_id`` is the one-dataset shorthand kept for the SDK/notebook
    # (see _resolved_dataset_ids).
    dataset_ids: list[uuid.UUID] | None = None
    dataset_id: uuid.UUID | None = None


class MetricRecommendationMetadata(BaseModel):
    applied_version: int | None = Field(default=None, ge=1)
    dismissed_version: int | None = Field(default=None, ge=1)
    intentionally_removed_keys: list[str] = Field(default_factory=list)
    contextual_suggestion_dismissals: dict[str, str] | None = None


class UpdateExperimentRequest(BaseModel):
    """All fields optional; only the ones actually set are written -- same
    "unset vs. null" convention ``UpsertReplicateRequest`` uses below. ``name``
    is how the GUI renames an experiment created with a placeholder name
    straight from the Experiments page; ``dataset_ids`` (a full replacement,
    ``[]`` to detach everything) is what the protocol canvas sends whenever
    its set of Dataset nodes changes, and ``dataset_id`` is the same thing
    for exactly one dataset -- the notebook's Step 2 attach-after-create
    flow, unchanged. ``design_spec`` is a full replacement, not a merge --
    the protocol canvas's "+ Make experimental factor" flow reads the current
    value, upserts-by-name into ``factors`` client-side, and PATCHes the
    whole dict back, same as how ``Protocol.graph`` is PATCHed.
    ``archived_at`` (a timestamp to archive, ``null`` to unarchive) is set by
    the GUI's Archive/Restore action. Archiving is refused while runs are
    active, and an archived experiment accepts no other change until restored."""

    name: str | None = None
    description: str | None = None
    # Free text, edited from the Design tab -- same "unset vs. null"
    # convention as every other field here.
    hypothesis: str | None = None
    dataset_ids: list[uuid.UUID] | None = None
    dataset_id: uuid.UUID | None = None
    design_spec: dict[str, Any] | None = None
    measurement_plan: dict[str, Any] | None = None
    measurement_validation_protocol_id: uuid.UUID | None = None
    metric_recommendations: MetricRecommendationMetadata | None = None
    archived_at: datetime | None = None


class ImportExperimentDefinitionRequest(BaseModel):
    """The portable, executable part of an experiment definition.

    This deliberately does not accept run history, generated cells, artifacts,
    published revisions, locks, or external artifact contents.  An import is a
    *new*, editable experiment: those records belong to the source experiment,
    while the graph keeps its Dataset/Knowledge/Skill references for the user
    to reconnect in the destination workspace.
    """

    name: str
    description: str | None = None
    hypothesis: str | None = None
    design_type: str = "factorial"
    task_brief: dict[str, Any] | None = None
    design_spec: dict[str, Any] | None = None
    measurement_plan: dict[str, Any] | None = None
    graph: dict[str, Any]
    # When supplied by the portable export, this becomes revision 1 on the
    # new protocol. `graph` remains the editable draft, so the source's
    # published-vs-draft state survives without reusing source revision IDs.
    published_graph: dict[str, Any] | None = None
    protocol_description: str | None = None


class GenerateDesignRequest(BaseModel):
    """An optional declaration to persist as part of generating cells.

    Keeping this small and purpose-specific prevents the Design panel's
    "apply" action from needing a PATCH followed by a POST in separate
    transactions.  When a declaration is supplied, generation sees that very
    declaration in the same database session.
    """

    hypothesis: str | None = None
    design_spec: dict[str, Any] | None = None
    measurement_plan: dict[str, Any] | None = None
    measurement_validation_protocol_id: uuid.UUID | None = None


class ExperimentResponse(BaseModel):
    id: uuid.UUID
    name: str
    description: str | None
    hypothesis: str | None
    design_type: str
    task_brief: dict[str, Any] | None
    design_spec: dict[str, Any] | None
    measurement_plan: dict[str, Any] | None
    metric_recommendations: dict[str, Any] | None
    metric_recommendation_set_version: int
    latest_test_run_id: uuid.UUID | None
    # Every dataset wired into this experiment's canvas, in wiring order (see
    # models/experiment_dataset.py). ``dataset_id`` is a read-only view of the
    # first one, kept so existing SDK/notebook callers that predate multiple
    # datasets keep working unchanged -- it is NOT a stored column any more.
    dataset_ids: list[uuid.UUID]
    dataset_id: uuid.UUID | None
    archived_at: datetime | None
    locked_at: datetime | None
    locked_protocol_revision_id: uuid.UUID | None
    # Kept alongside the lock timestamp so a portable definition can carry
    # the exact design declaration that was approved for execution.
    locked_design_spec: dict[str, Any] | None
    locked_measurement_plan: dict[str, Any] | None
    created_at: datetime
    updated_at: datetime


def _experiment_response(e: Any, dataset_ids: list[uuid.UUID]) -> ExperimentResponse:
    design_spec = normalize_design_spec(e.design_spec)
    locked_design_spec = normalize_design_spec(e.locked_design_spec)
    metrics = (design_spec or {}).get("metrics")
    locked_metrics = (locked_design_spec or {}).get("metrics")
    return ExperimentResponse(
        id=e.id,
        name=e.name,
        description=e.description,
        hypothesis=e.hypothesis,
        design_type=e.design_type,
        task_brief=e.task_brief,
        design_spec=design_spec,
        measurement_plan=(
            normalize_experiment_measurement_plan(e.measurement_plan, metrics)
            if e.measurement_plan is not None or metrics
            else None
        ),
        metric_recommendations=e.metric_recommendations,
        metric_recommendation_set_version=CURRENT_RECOMMENDATION_SET_VERSION,
        latest_test_run_id=e.latest_test_run_id,
        dataset_ids=dataset_ids,
        dataset_id=dataset_ids[0] if dataset_ids else None,
        archived_at=e.archived_at,
        locked_at=e.locked_at,
        locked_protocol_revision_id=e.locked_protocol_revision_id,
        locked_design_spec=locked_design_spec,
        locked_measurement_plan=(
            normalize_experiment_measurement_plan(e.locked_measurement_plan, locked_metrics)
            if e.locked_measurement_plan is not None or locked_metrics
            else None
        ),
        created_at=e.created_at,
        updated_at=e.updated_at,
    )


def _locked_design_change_is_replicates_only(current: dict[str, Any] | None, proposed: dict[str, Any] | None) -> bool:
    """Whether a locked design patch changes only the replicate count."""
    before = deepcopy(current or {})
    after = deepcopy(proposed or {})
    before.pop("replicates", None)
    after.pop("replicates", None)
    return before == after


def _reject_locked_mutation(experiment: Any, fields: dict[str, Any]) -> None:
    if experiment.locked_at is None:
        return
    # Identity/lifecycle metadata does not alter what runs. Everything that
    # changes the design/canvas wiring is blocked, except replicate count.
    disallowed = set(fields) - {"name", "description", "archived_at", "design_spec"}
    design_changed_beyond_replicates = "design_spec" in fields and not _locked_design_change_is_replicates_only(
        experiment.design_spec, fields["design_spec"]
    )
    if disallowed or design_changed_beyond_replicates:
        raise HTTPException(
            status_code=409,
            detail="Experiment is locked. Unlock it before changing the canvas or design.",
        )


def _localize_imported_mcp_references(
    graph: dict[str, Any],
    measurement_plan: dict[str, Any] | None,
    server_ids_by_name: dict[str, str],
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Replace installation-specific MCP UUIDs using portable server names."""
    localized_graph = deepcopy(graph)
    localized_plan = deepcopy(measurement_plan)
    server_id_by_node: dict[str, str] = {}

    for node in localized_graph.get("nodes", []):
        if not isinstance(node, dict) or node.get("type") not in {"mcp_tool", "mcp_scikit_learn", "mcp_client_tool"}:
            continue
        data = node.get("data")
        config = data.get("config") if isinstance(data, dict) else None
        if not isinstance(config, dict):
            continue
        server_id = server_ids_by_name.get(str(config.get("server_name") or ""))
        if server_id is None:
            continue
        config["server_id"] = server_id
        server_id_by_node[str(node.get("id"))] = server_id

    if localized_plan is not None:
        for producer in localized_plan.get("producers", []):
            if not isinstance(producer, dict) or producer.get("producer_id") != "asaree.mcp_tool":
                continue
            config = producer.get("config")
            if not isinstance(config, dict):
                continue
            server_id = server_id_by_node.get(str(config.get("mcp_node_id") or ""))
            if server_id is not None:
                config["server_id"] = server_id

    return localized_graph, localized_plan


async def _validated_dataset_ids(dataset_ids: list[uuid.UUID], db: DbSession, user: CurrentUser) -> list[uuid.UUID]:
    for dataset_id in dataset_ids:
        dataset = await get_dataset(db, dataset_id)
        if dataset is None or dataset.owner_id != user.id:
            raise HTTPException(status_code=404, detail="No such dataset")
    return dataset_ids


def _resolved_dataset_ids(fields: dict[str, Any]) -> list[uuid.UUID] | None:
    """The dataset list a request is asking for, or ``None`` to leave the
    experiment's datasets alone.

    ``dataset_ids`` wins when both are given. ``dataset_id`` is the
    one-dataset shorthand: a value means "exactly this one", and an explicit
    ``null`` means "none" -- the same detach it always meant, now expressed as
    emptying the list. *Unset* is what leaves things untouched, which is why
    this reads an ``exclude_unset`` dump rather than the model itself.
    """
    if fields.get("dataset_ids") is not None:
        return list(fields["dataset_ids"])
    if "dataset_id" in fields:
        return [fields["dataset_id"]] if fields["dataset_id"] is not None else []
    return None


class UpsertReplicateRequest(BaseModel):
    """All fields optional; only the ones actually set are written.

    ``factor_values``/``metric_values``/``artifacts`` are merged into
    whatever's already stored, not replaced — pass just the pre-scoring
    fields (e.g. ``artifacts={"payload": ..., "code_sha256": ...}``) on the
    first call, just the post-scoring ones (``metric_values={"roc_auc": ...}``,
    ``artifacts={"permutation_importance_top15": [...]}``) on the second —
    both land on the same row, neither erases the other.
    """

    run_id: uuid.UUID | None = None
    workspace_id: str | None = None
    factor_values: dict[str, Any] | None = None
    metric_values: dict[str, Any] | None = None
    artifacts: dict[str, Any] | None = None


class ReplicateResponse(BaseModel):
    """One replicate result and its owning cell's immutable design context."""

    id: uuid.UUID
    cell_id: uuid.UUID
    cell_label: str
    replicate_label: str
    replicate_number: int
    # Which generation of the design this replicate belongs to. Rows returned by
    # the default (unfiltered) reads are always the current revision's.
    design_revision_id: uuid.UUID
    run_id: uuid.UUID | None
    workspace_id: str | None
    factor_values: dict[str, Any] | None
    metric_values: dict[str, Any] | None
    artifacts: dict[str, Any] | None
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


class MetricAggregate(BaseModel):
    sum: float
    count: int


class CellSummaryResponse(BaseModel):
    """One cell's replicate counts and per-metric sum/count, aggregated server-side."""

    cell_id: uuid.UUID
    cell_label: str
    factor_values: dict[str, Any]
    replicate_count: int
    scored_count: int
    updated_at: datetime | None
    metrics: dict[str, MetricAggregate]


async def _get_owned_experiment(db: DbSession, experiment_id: uuid.UUID, user: CurrentUser) -> Any:
    experiment = await get_experiment(db, experiment_id)
    if experiment is None or experiment.owner_id != user.id:
        raise HTTPException(status_code=404, detail="No such experiment")
    return experiment


async def _get_editable_experiment(db: DbSession, experiment_id: uuid.UUID, user: CurrentUser) -> Any:
    experiment = await _get_owned_experiment(db, experiment_id, user)
    reject_archived(experiment)
    return experiment


async def _measurement_validation_graph(
    db: DbSession,
    *,
    experiment_id: uuid.UUID,
    owner_id: uuid.UUID,
    protocol_id: uuid.UUID | None,
) -> dict[str, Any]:
    if protocol_id is None:
        return {"nodes": [], "edges": []}
    protocols = await list_protocols(db, owner_id=owner_id, experiment_id=experiment_id)
    protocol = next((candidate for candidate in protocols if candidate.id == protocol_id), None)
    if protocol is None:
        raise HTTPException(status_code=422, detail="Select a protocol linked to this experiment.")
    return protocol.graph or {"nodes": [], "edges": []}


async def _require_valid_measurement_plan(
    db: DbSession,
    *,
    document: dict[str, Any] | None,
    metrics: Any,
    graph: dict[str, Any] | None,
    experiment_id: uuid.UUID,
    owner_id: uuid.UUID,
    allow_preserved_bindings: bool = True,
) -> None:
    """Apply production plan validation consistently at every write boundary."""
    try:
        report = await validate_experiment_measurement_plan(
            db,
            document=document,
            metrics=metrics,
            graph=graph,
            experiment_id=experiment_id,
            owner_id=owner_id,
            allow_preserved_bindings=allow_preserved_bindings,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if issues := blocking_measurement_plan_issues(report):
        raise HTTPException(status_code=422, detail="; ".join(issue.message for issue in issues))


@router.post("", response_model=ExperimentResponse, status_code=201)
async def create_experiment_endpoint(
    body: CreateExperimentRequest, user: CurrentUser, db: DbSession
) -> ExperimentResponse:
    name = (body.name or "").strip()
    if name and await get_experiment_by_name(db, name, owner_id=user.id) is not None:
        raise HTTPException(status_code=409, detail="An experiment with this name already exists")
    dataset_ids = await _validated_dataset_ids(
        _resolved_dataset_ids(body.model_dump(exclude_unset=True)) or [], db, user
    )
    fields: dict[str, Any] = {
        "description": body.description,
        "design_type": body.design_type,
        "task_brief": body.task_brief,
        "design_spec": (
            normalize_design_spec({"factors": [f.model_dump() for f in body.factors]}) if body.factors else None
        ),
        "measurement_plan": body.measurement_plan,
        "dataset_ids": dataset_ids,
    }
    # No name given -> the server names it, and the 409 above is unreachable:
    # allocation and insert share this request's transaction, so there is no
    # window for another session to take the name in between.
    try:
        experiment = (
            await create_untitled_experiment(db, owner_id=user.id, **fields)
            if not name
            else await create_experiment(db, name=name, owner_id=user.id, **fields)
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if body.measurement_plan is not None:
        await _require_valid_measurement_plan(
            db,
            document=experiment.measurement_plan,
            metrics=(experiment.design_spec or {}).get("metrics"),
            graph={"nodes": [], "edges": []},
            experiment_id=experiment.id,
            owner_id=experiment.owner_id,
            allow_preserved_bindings=False,
        )
    # An experiment's primary GUI is its protocol canvas. Create that durable
    # shell in the same transaction so API/SDK-created experiments do not
    # depend on somebody opening the GUI before their canvas exists.
    await create_protocol(
        db,
        name=generated_protocol_name(experiment.name, experiment.id),
        owner_id=experiment.owner_id,
        experiment_id=experiment.id,
    )
    return _experiment_response(experiment, await get_experiment_dataset_ids(db, experiment.id))


@router.post("/import-definition", response_model=ExperimentResponse, status_code=201)
async def import_experiment_definition_endpoint(
    body: ImportExperimentDefinitionRequest, user: CurrentUser, db: DbSession
) -> ExperimentResponse:
    """Create a fresh experiment and its canvas from a portable definition.

    Both inserts use this request's one database transaction.  If validation or
    protocol creation fails, the session dependency rolls the experiment back
    as well, so this endpoint can never leave an orphaned half-import behind.
    """
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Experiment name cannot be empty")
    if not isinstance(body.graph.get("nodes"), list) or not isinstance(body.graph.get("edges"), list):
        raise HTTPException(status_code=422, detail="The imported definition must contain a graph with nodes and edges")
    if body.published_graph is not None and (
        not isinstance(body.published_graph.get("nodes"), list)
        or not isinstance(body.published_graph.get("edges"), list)
    ):
        raise HTTPException(status_code=422, detail="The imported published canvas must contain nodes and edges")

    graph = normalize_protocol_graph(body.graph)
    servers = await mcp_service.list_servers(owner_id=user.id)
    from asaree.services.package_connections import service_identity

    server_ids_by_name = {str(server.name): str(server.id) for server in servers if service_identity(server)}
    graph, measurement_plan = _localize_imported_mcp_references(graph, body.measurement_plan, server_ids_by_name)

    try:
        design_spec = normalize_design_spec(body.design_spec, validate_metrics=True)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    # JSON has no asset bytes. Preserve its definition as an editable draft;
    # only trusted built-ins can be matched automatically in the destination.
    try:
        async with db.begin_nested():
            experiment = await create_experiment_with_available_name(
                db, name=name, owner_id=user.id, description=body.description,
                hypothesis=body.hypothesis,
                design_type=body.design_type, task_brief=body.task_brief,
                design_spec=design_spec, measurement_plan=measurement_plan,
            )
            await create_protocol(db, name=generated_protocol_name(experiment.name, experiment.id),
                owner_id=user.id, description=body.protocol_description,
                experiment_id=experiment.id, graph=graph)
    except IntegrityError as exc:
        if "uq_research_experiments_owner_name" in str(exc.orig):
            raise HTTPException(status_code=409, detail="An experiment with this name already exists") from exc
        raise
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _experiment_response(experiment, [])


@router.get("", response_model=list[ExperimentResponse])
async def list_experiments_endpoint(
    user: CurrentUser, db: DbSession, include_archived: bool = False
) -> list[ExperimentResponse]:
    experiments = await list_experiments(db, owner_id=user.id, include_archived=include_archived)
    # One query for every experiment's datasets, not one per experiment.
    by_experiment = await get_dataset_ids_by_experiment(db, [e.id for e in experiments])
    return [_experiment_response(e, by_experiment.get(e.id, [])) for e in experiments]


@router.get("/{experiment_id}", response_model=ExperimentResponse)
async def get_experiment_endpoint(experiment_id: uuid.UUID, user: CurrentUser, db: DbSession) -> ExperimentResponse:
    experiment = await _get_owned_experiment(db, experiment_id, user)
    return _experiment_response(experiment, await get_experiment_dataset_ids(db, experiment_id))


class MeasurementPlanValidationRequest(BaseModel):
    measurement_plan: dict[str, Any] | None
    metrics: list[dict[str, Any]]
    graph: dict[str, Any]


class MeasurementPlanValidationIssueResponse(BaseModel):
    code: str
    message: str
    path: str
    blocking: bool = True


class MeasurementPlanValidationResponse(BaseModel):
    valid: bool
    issues: list[MeasurementPlanValidationIssueResponse]


class MeasurementCapabilitiesResponse(BaseModel):
    outputs: dict[str, list[str]]


def _measurement_capability_outputs(experiment_id: uuid.UUID) -> dict[str, list[str]]:
    snapshot = ExperimentSnapshot(
        experiment_id=str(experiment_id),
        inputs={"attempt.runtime": MeasurementInput(value_type="runtime_facts", value={})},
    )
    capabilities = MeasurementEngine([RuntimeMetricProducer(), NodeRuntimeMetricProducer()]).list_capabilities(snapshot)
    return {capability.producer_id: sorted(capability.scalar_outputs) for capability in capabilities}


@router.get(
    "/{experiment_id}/measurement-capabilities",
    response_model=MeasurementCapabilitiesResponse,
)
async def get_measurement_capabilities_endpoint(
    experiment_id: uuid.UUID,
    user: CurrentUser,
    db: DbSession,
) -> MeasurementCapabilitiesResponse:
    """Discover built-in scalar outputs through the measurement engine."""
    await _get_owned_experiment(db, experiment_id, user)
    return MeasurementCapabilitiesResponse(outputs=_measurement_capability_outputs(experiment_id))


@router.post(
    "/{experiment_id}/measurement-plan/validate",
    response_model=MeasurementPlanValidationResponse,
)
async def validate_measurement_plan_endpoint(
    experiment_id: uuid.UUID,
    body: MeasurementPlanValidationRequest,
    user: CurrentUser,
    db: DbSession,
) -> MeasurementPlanValidationResponse:
    """Validate the Design tab's unsaved draft through the production validator."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    report = await validate_experiment_measurement_plan(
        db,
        document=body.measurement_plan,
        metrics=body.metrics,
        graph=body.graph,
        experiment_id=experiment.id,
        owner_id=experiment.owner_id,
    )
    return MeasurementPlanValidationResponse(
        valid=report.valid,
        issues=[
            MeasurementPlanValidationIssueResponse(
                code=issue.code,
                message=issue.message,
                path=issue.path,
                blocking=measurement_plan_issue_is_blocking(issue),
            )
            for issue in report.issues
        ],
    )


@router.patch("/{experiment_id}", response_model=ExperimentResponse)
async def update_experiment_endpoint(
    experiment_id: uuid.UUID, body: UpdateExperimentRequest, user: CurrentUser, db: DbSession
) -> ExperimentResponse:
    experiment = await _get_owned_experiment(db, experiment_id, user)
    fields = body.model_dump(exclude_unset=True)
    validation_protocol_id = fields.pop("measurement_validation_protocol_id", None)
    if fields.get("archived_at", experiment.archived_at) is not None and set(fields) - {"archived_at"}:
        reject_archived(experiment)
    if fields.get("archived_at") is not None and experiment.archived_at is None:
        await require_archivable(db, experiment_id)
    if "design_spec" in fields:
        try:
            fields["design_spec"] = normalize_design_spec(fields["design_spec"], validate_metrics=True)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    _reject_locked_mutation(experiment, fields)
    if "measurement_plan" in fields:
        validation_design = fields.get("design_spec", experiment.design_spec) or {}
        validation_graph = await _measurement_validation_graph(
            db,
            experiment_id=experiment.id,
            owner_id=experiment.owner_id,
            protocol_id=validation_protocol_id,
        )
        await _require_valid_measurement_plan(
            db,
            document=fields["measurement_plan"],
            metrics=validation_design.get("metrics"),
            graph=validation_graph,
            experiment_id=experiment.id,
            owner_id=experiment.owner_id,
        )
    if "name" in fields and fields["name"] is not None:
        existing = await get_experiment_by_name(db, fields["name"], owner_id=user.id)
        if existing is not None and existing.id != experiment_id:
            raise HTTPException(status_code=409, detail="An experiment with this name already exists")
    # Datasets are join-table rows, so they're written separately from the
    # plain-column setattr path below -- and popped out of `fields` first, or
    # update_experiment would reject them as not settable.
    requested_dataset_ids = _resolved_dataset_ids(fields)
    fields.pop("dataset_ids", None)
    fields.pop("dataset_id", None)
    if requested_dataset_ids is not None:
        await _validated_dataset_ids(requested_dataset_ids, db, user)
        await set_experiment_datasets(db, experiment_id, requested_dataset_ids)
    if fields:
        try:
            experiment = await update_experiment(db, experiment_id, fields=fields)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        assert experiment is not None  # existence already checked above
    if fields.get("name"):
        # A protocol's name is a snapshot of the experiment's name at the
        # moment the canvas created it; re-sync it here, server-side, so an
        # SDK/notebook rename fixes it up too and not just the GUI's.
        await sync_protocol_names_to_experiment(
            db, experiment_id=experiment_id, experiment_name=experiment.name, owner_id=user.id
        )
    response = _experiment_response(experiment, await get_experiment_dataset_ids(db, experiment_id))
    if "archived_at" in fields:
        # Before answering: the list is refetched straight away, and must show
        # the experiment in its new tab.
        await db.commit()
    return response


@router.post("/{experiment_id}/lock", response_model=ExperimentResponse)
async def lock_experiment_endpoint(experiment_id: uuid.UUID, user: CurrentUser, db: DbSession) -> ExperimentResponse:
    """Record the published canvas/design snapshot that is approved to run."""
    experiment = await _get_editable_experiment(db, experiment_id, user)
    protocols = await list_protocols(db, owner_id=user.id, experiment_id=experiment_id)
    published_revision_id: uuid.UUID | None = None
    published_graph: dict[str, Any] | None = None
    for candidate in protocols:
        published = await get_published_revision(db, candidate)
        if published is not None and is_draft_published(candidate, published):
            published_revision_id = published.id
            published_graph = published.graph
            break
    if published_revision_id is None:
        raise HTTPException(status_code=409, detail="Publish the latest canvas before locking this experiment.")
    await _require_valid_measurement_plan(
        db,
        document=experiment.measurement_plan,
        metrics=(experiment.design_spec or {}).get("metrics"),
        graph=published_graph,
        experiment_id=experiment.id,
        owner_id=experiment.owner_id,
    )
    experiment = await update_experiment(
        db,
        experiment_id,
        fields={
            "locked_at": datetime.now(UTC),
            "locked_protocol_revision_id": published_revision_id,
            "locked_design_spec": deepcopy(experiment.design_spec),
            "locked_measurement_plan": deepcopy(experiment.measurement_plan),
        },
    )
    assert experiment is not None
    return _experiment_response(experiment, await get_experiment_dataset_ids(db, experiment_id))


@router.post("/{experiment_id}/unlock", response_model=ExperimentResponse)
async def unlock_experiment_endpoint(experiment_id: uuid.UUID, user: CurrentUser, db: DbSession) -> ExperimentResponse:
    experiment = await _get_editable_experiment(db, experiment_id, user)
    experiment = await update_experiment(
        db,
        experiment_id,
        fields={
            "locked_at": None,
            "locked_protocol_revision_id": None,
            "locked_design_spec": None,
            "locked_measurement_plan": None,
        },
    )
    assert experiment is not None
    return _experiment_response(experiment, await get_experiment_dataset_ids(db, experiment_id))


class DeletionImpactResponse(BaseModel):
    version_count: int
    run_count: int
    # Replicates and dataset rows with recorded scores.
    result_count: int


@router.get("/{experiment_id}/deletion-impact", response_model=DeletionImpactResponse)
async def get_deletion_impact_endpoint(
    experiment_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> DeletionImpactResponse:
    """What permanently deleting this experiment would destroy."""
    await _get_owned_experiment(db, experiment_id, user)
    return DeletionImpactResponse(**await get_deletion_impact(db, experiment_id))


@router.delete("/{experiment_id}", status_code=204)
async def delete_experiment_endpoint(experiment_id: uuid.UUID, user: CurrentUser, db: DbSession) -> None:
    """Permanently delete an archived experiment: its canvas, published versions,
    runs, results, agents and workspace files. Shared library items it used
    (datasets, skills, personas, knowledge, connections) are kept.

    409 unless it is archived and has no active runs. Agent history and files
    are removed shortly afterwards by the result worker."""
    await _get_owned_experiment(db, experiment_id, user)
    await require_deletable(db, experiment_id)
    await delete_experiment(db, experiment_id)
    # Before answering, so a list refetched straight away no longer has it and
    # a constraint checked at commit is reported rather than lost.
    await db.commit()


@router.post("/{experiment_id}/generate-design", response_model=list[ReplicateResponse])
async def generate_design_endpoint(
    experiment_id: uuid.UUID,
    user: CurrentUser,
    db: DbSession,
    body: GenerateDesignRequest | None = None,
    include_replicates: bool = True,
) -> list[ReplicateResponse] | Response:
    """Materialize one result row per replicate of every cell in the
    experiment's declared factor cross product.

    Safe to call again: a design producing the same set of cells merges into
    the current revision, and one producing a different set opens a new
    revision, carrying forward the results of every combination the two share.
    The previous design's cells become history rather than lingering in the
    current view (see ``generate_design_cells``).

    ``include_replicates=false`` answers 204 instead of listing every replicate:
    the canvas re-reads what it needs, and a 15,786-replicate list is megabytes
    nobody looks at. The SDK keeps the default, which returns the list."""
    experiment = await _get_editable_experiment(db, experiment_id, user)
    if body is not None:
        fields = body.model_dump(exclude_unset=True)
        validation_protocol_id = fields.pop("measurement_validation_protocol_id", None)
        if "design_spec" in fields:
            try:
                fields["design_spec"] = normalize_design_spec(fields["design_spec"], validate_metrics=True)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        if fields:
            _reject_locked_mutation(experiment, fields)
            if "measurement_plan" in fields:
                validation_design = fields.get("design_spec", experiment.design_spec) or {}
                validation_graph = await _measurement_validation_graph(
                    db,
                    experiment_id=experiment.id,
                    owner_id=experiment.owner_id,
                    protocol_id=validation_protocol_id,
                )
                await _require_valid_measurement_plan(
                    db,
                    document=fields["measurement_plan"],
                    metrics=validation_design.get("metrics"),
                    graph=validation_graph,
                    experiment_id=experiment.id,
                    owner_id=experiment.owner_id,
                )
            experiment = await update_experiment(db, experiment_id, fields=fields)
            assert experiment is not None  # existence already checked above
    design_spec = experiment.design_spec or {}
    factors = design_spec.get("factors") or []
    try:
        replicates = await generate_design_cells(
            db,
            experiment_id=experiment_id,
            factors=factors,
            replicates=design_spec.get("replicates") or 1,
            randomization_seed=design_spec.get("randomization_seed"),
            design_spec=experiment.design_spec,
        )
    except DesignValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if not include_replicates:
        return Response(status_code=204)
    return [ReplicateResponse.model_validate(replicate) for replicate in replicates]


class DesignRevisionResponse(BaseModel):
    id: uuid.UUID
    revision: int
    # Null = this is the experiment's current design; a timestamp = when it
    # was replaced. The frontend keys "current vs history" off this.
    superseded_at: datetime | None
    # The design_spec snapshot that produced this revision, so a superseded
    # revision's numbers stay interpretable after the experiment's own spec
    # has moved on.
    design_spec: dict[str, Any] | None
    cell_count: int
    replicate_count: int
    scored_replicate_count: int
    created_at: datetime


class DesignImpactResponse(BaseModel):
    has_generated_design: bool
    regeneration_required: bool
    current_cell_count: int
    proposed_cell_count: int
    added_cell_count: int
    retained_cell_count: int
    removed_cell_count: int
    current_replicate_count: int
    proposed_replicate_count: int
    added_replicate_count: int
    retained_replicate_count: int
    removed_replicate_count: int
    # Why an update is required, not just that it is -- a coordination-strategy
    # change adds and removes no cells, so the counts alone would read as "no
    # change" beside the banner demanding one.
    regeneration_reasons: list[str] = []


@router.get("/{experiment_id}/design-impact", response_model=DesignImpactResponse)
async def design_impact_endpoint(experiment_id: uuid.UUID, user: CurrentUser, db: DbSession) -> DesignImpactResponse:
    """Preview the cell-set change regeneration would make, without writing it."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    try:
        impact = await get_design_impact(db, experiment_id=experiment_id, design_spec=experiment.design_spec)
    except DesignValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return DesignImpactResponse(**impact.__dict__)


@router.get("/{experiment_id}/design-revisions", response_model=list[DesignRevisionResponse])
async def list_design_revisions_endpoint(
    experiment_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> list[DesignRevisionResponse]:
    """Every generation of this experiment's design, current one first."""
    await _get_owned_experiment(db, experiment_id, user)
    summaries = await list_revision_summaries(db, experiment_id=experiment_id)
    return [
        DesignRevisionResponse(
            id=s.revision.id,
            revision=s.revision.revision,
            superseded_at=s.revision.superseded_at,
            design_spec=normalize_design_spec(s.revision.design_spec),
            cell_count=s.cell_count,
            replicate_count=s.replicate_count,
            scored_replicate_count=s.scored_replicate_count,
            created_at=s.revision.created_at,
        )
        for s in summaries
    ]


@router.delete("/{experiment_id}/design-revisions/{revision_id}", status_code=204)
async def delete_design_revision_endpoint(
    experiment_id: uuid.UUID, revision_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> None:
    """Permanently delete a superseded design and every cell under it.

    409 for the current design: replacing it is what generate-design does, and
    deleting it would leave the experiment with no design at all. 404 if the
    revision belongs to a different experiment, so a revision id from one
    experiment can't be used to delete through another."""
    await _get_editable_experiment(db, experiment_id, user)
    revision = await get_revision(db, revision_id)
    if revision is None or revision.experiment_id != experiment_id:
        raise HTTPException(status_code=404, detail="No such design revision")
    try:
        await delete_revision(db, revision_id)
    except DesignRevisionError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


class AnalyzeFactorialRequest(BaseModel):
    """The spinal_surgery use case's specific methodology (design doc §10) —
    not the generic nonparametric-regression capability tracked separately
    (ASAREE#1). Deliberately explicit rather than inferred: ``positive_levels``
    and ``reference_condition`` are exactly the two things the source notebook
    reads from a manifest instead of guessing, because guessing (e.g. a
    substring match on a model name) can silently invert an effect's sign.
    """

    condition_factors: list[str]
    positive_levels: dict[str, Any]
    reference_condition: dict[str, Any]
    primary_metric: str
    alpha: float = 0.05
    delta: float = 0.05
    n_resamples: int = 10_000
    seed: int = 42
    failure_flag_key: str = "failure_flag"
    cost_keys: list[str] = ["total_tokens", "usd", "wallclock_s"]  # noqa: RUF012


@router.post("/{experiment_id}/analyze")
async def analyze_factorial_endpoint(
    experiment_id: uuid.UUID, body: AnalyzeFactorialRequest, user: CurrentUser, db: DbSession,
    protocol_id: uuid.UUID | None = None,
    design_revision_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
) -> dict[str, Any]:
    """Failure homogeneity, factorial effects (Freedman-Lane + max-stat FWER),
    estimated marginal means, non-inferiority vs. the reference condition
    (BCa bootstrap + Holm), and heteroscedasticity diagnostics — computed
    fresh from this experiment's current replicate results, not persisted."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    selection = await _factorial_analysis_selection(
        db, experiment, protocol_id=protocol_id, design_revision_id=design_revision_id,
        protocol_revision_id=protocol_revision_id,
    )
    if selection["consumption_mode"] == "per_row":
        return _row_analysis_unavailable()
    # The request's legacy field name means an explicit comparison choice,
    # never an experiment-owned primary declaration.
    selected_design = selection["design_spec"]
    metric = next((
        metric for metric in (selected_design or {}).get('metrics', [])
        if metric.get('name') == body.primary_metric or metric.get('catalogKey') == body.primary_metric
    ), None)
    if metric is None:
        raise HTTPException(
            status_code=422,
            detail=f"{body.primary_metric!r} is not a declared comparison metric.",
        )
    replicates = selection["replicates"]
    try:
        analysis = (
            analyze_binary_factorial
            if metric.get("valueType") == "boolean"
            else analyze_factorial
        )
        return analysis(
            replicates,
            condition_factors=body.condition_factors,
            positive_levels=body.positive_levels,
            reference_condition=body.reference_condition,
            primary_metric=body.primary_metric,
            alpha=body.alpha,
            delta=body.delta,
            n_resamples=body.n_resamples,
            seed=body.seed,
            failure_flag_key=body.failure_flag_key,
            cost_keys=body.cost_keys,
        )
    except FactorialAnalysisError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


class ResultsResponse(BaseModel):
    available: bool
    # Set only when available is False -- why there's nothing to show yet
    # (no factors/comparison metric selected, a factor with other than 2
    # levels, or not enough scored replicates), surfaced as one consistent
    # state for the Results tab regardless of which precondition failed.
    reason: str | None
    analysis: dict[str, Any] | None
    # analysis["emm_cells"], picked by the explicitly selected metric's
    # direction -- analyze_factorial itself has no notion of "best," only
    # non-inferiority vs. a reference condition.
    best_condition: dict[str, Any] | None


def _row_analysis_unavailable() -> dict[str, Any]:
    return {
        "available": False,
        "reason": "Per-row executions are available for inspection and export; factorial analysis is not supported.",
        "analysis": None,
        "best_condition": None,
    }


async def _factorial_analysis_selection(
    db: DbSession,
    experiment: Any,
    *,
    protocol_id: uuid.UUID | None,
    design_revision_id: uuid.UUID | None,
    protocol_revision_id: uuid.UUID | None,
) -> dict[str, Any]:
    """Resolve mode and design from the same publication/revision selectors as Results."""
    try:
        projection = await summarize_experiment_run_results(
            db, experiment_id=experiment.id, design_spec=experiment.design_spec,
            protocol_id=protocol_id, design_revision_id=design_revision_id,
            protocol_revision_id=protocol_revision_id,
        )
    except RunResultsProjectionError as exc:
        if str(exc).startswith("Use execution-results"):
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        status = 422 if str(exc) == "ambiguous_protocol" else 404
        raise HTTPException(status_code=status, detail=str(exc)) from exc
    replicates = [SimpleNamespace(
        replicate_label=row["replicate_label"], cell_label=row["cell_label"],
        factor_values=row["factor_values"], metric_values=row["metric_values"],
        run_id=row.get("run_id"), workspace_id=row.get("workspace_id"),
        artifacts={"metric_evaluation": row.get("metric_evaluation")},
    ) for row in projection["replicates"]]
    return {
        "consumption_mode": projection["consumption_mode"],
        "design_spec": projection["selected_design_spec"], "replicates": replicates,
    }


class RunResultsResponse(BaseModel):
    """The general-purpose results scorecard, unlike the optional factorial analysis."""

    overview: dict[str, Any]
    metric_keys: list[str]
    metric_types: dict[str, str]
    metric_aggregations: dict[str, str]
    metric_directions: dict[str, str]
    primary_metric: str | None
    primary_metric_direction: str | None
    cells: list[dict[str, Any]]
    replicates: list[dict[str, Any]]
    consumption_mode: str
    row_results: list[dict[str, Any]]
    row_cells: list[dict[str, Any]] = Field(default_factory=list)
    row_summary: dict[str, Any] | None


@router.get("/{experiment_id}/results", response_model=ResultsResponse)
async def get_experiment_results_endpoint(
    experiment_id: uuid.UUID, user: CurrentUser, db: DbSession,
    protocol_id: uuid.UUID | None = None,
    design_revision_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
    metric: str | None = None,
) -> ResultsResponse:
    """See services.factorial_analysis.analyze_experiment_design -- this
    endpoint is a thin pass-through, all the real derivation/wrapping logic
    lives there so it's unit-testable without a request/response cycle."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    selection = await _factorial_analysis_selection(
        db, experiment, protocol_id=protocol_id, design_revision_id=design_revision_id,
        protocol_revision_id=protocol_revision_id,
    )
    if selection["consumption_mode"] == "per_row":
        return ResultsResponse(**_row_analysis_unavailable())
    replicates = selection["replicates"]
    result = analyze_experiment_design(
        selection["design_spec"], replicates, consumption_mode="whole_dataset", metric_name=metric)
    return ResultsResponse(**result)


@router.get("/{experiment_id}/run-results", response_model=RunResultsResponse)
async def get_experiment_run_results_endpoint(
    experiment_id: uuid.UUID,
    user: CurrentUser,
    db: DbSession,
    protocol_id: uuid.UUID | None = None,
    design_revision_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
) -> RunResultsResponse:
    """Operational Results for the selected published protocol and design."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    try:
        results = await summarize_experiment_run_results(
            db,
            experiment_id=experiment_id,
            design_spec=experiment.design_spec,
            protocol_id=protocol_id,
            design_revision_id=design_revision_id,
            protocol_revision_id=protocol_revision_id,
        )
    except RunResultsProjectionError as exc:
        if str(exc).startswith("Use execution-results"):
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        if str(exc) == "ambiguous_protocol":
            raise HTTPException(status_code=422, detail="ambiguous_protocol") from exc
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return RunResultsResponse(**results)


@router.get("/{experiment_id}/run-results.csv")
async def export_run_results_csv_endpoint(
    experiment_id: uuid.UUID,
    user: CurrentUser,
    db: DbSession,
    protocol_id: uuid.UUID | None = None,
    design_revision_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
) -> Response:
    """Download the same enriched data shown on the Results tab."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    try:
        results = await summarize_experiment_run_results(
            db, experiment_id=experiment_id, design_spec=experiment.design_spec,
            protocol_id=protocol_id, design_revision_id=design_revision_id, protocol_revision_id=protocol_revision_id,
        )
    except RunResultsProjectionError as exc:
        if str(exc).startswith("Use execution-results"):
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        if str(exc) == "ambiguous_protocol":
            raise HTTPException(status_code=422, detail="ambiguous_protocol") from exc
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    row_mode = results["consumption_mode"] == "per_row"
    csv_text = result_rows_to_csv(
        results["row_results"] if row_mode else results["replicates"],
        results.get("selected_design_spec", experiment.design_spec),
        consumption_mode=results["consumption_mode"],
    )
    filename = _UNSAFE_FILENAME_CHAR.sub("_", experiment.name.strip()) or "experiment"
    return Response(
        content=csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}-results.csv"'},
    )


@router.get("/{experiment_id}/run-results.schema.json")
async def get_run_results_schema_endpoint(
    experiment_id: uuid.UUID,
    user: CurrentUser,
    db: DbSession,
    protocol_id: uuid.UUID | None = None,
    design_revision_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
) -> dict[str, Any]:
    """Machine-readable factor encoding and outcome types for Results CSV consumers."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    try:
        results = await summarize_experiment_run_results(
            db, experiment_id=experiment_id, design_spec=experiment.design_spec,
            protocol_id=protocol_id, design_revision_id=design_revision_id, protocol_revision_id=protocol_revision_id,
        )
    except RunResultsProjectionError as exc:
        if str(exc).startswith("Use execution-results"):
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        if str(exc) == "ambiguous_protocol":
            raise HTTPException(status_code=422, detail="ambiguous_protocol") from exc
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return result_rows_schema(
        results["row_results"] if results["consumption_mode"] == "per_row" else results["replicates"],
        results["metric_types"], results["metric_aggregations"],
        results.get("selected_design_spec", experiment.design_spec),
        consumption_mode=results["consumption_mode"],
    )


@router.put("/{experiment_id}/replicates/{replicate_label}", response_model=ReplicateResponse)
async def upsert_replicate_endpoint(
    experiment_id: uuid.UUID,
    replicate_label: str,
    body: UpsertReplicateRequest,
    user: CurrentUser,
    db: DbSession,
) -> ReplicateResponse:
    experiment = await _get_editable_experiment(db, experiment_id, user)
    # This endpoint edits the current replicate projection. If its only run is
    # against an older canvas, that record is immutable history; users must
    # create a new attempt before recording new values.
    trials = await list_experiment_trials(db, experiment_id=experiment_id)
    trial = next((candidate for candidate in trials if candidate.replicate_label == replicate_label), None)
    if trial is not None and trial.obsolete:
        raise HTTPException(
            status_code=409, detail="This run is obsolete history. Re-run the replicate before recording results."
        )
    fields = body.model_dump(exclude_unset=True)
    if "metric_values" in fields:
        try:
            fields["metric_values"] = validate_metric_values(
                (experiment.design_spec or {}).get("metrics"), fields["metric_values"]
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    try:
        replicate = await upsert_replicate(
            db, experiment_id=experiment_id, replicate_label=replicate_label, fields=fields
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return ReplicateResponse.model_validate(replicate)


@router.get("/{experiment_id}/replicates/{replicate_label}", response_model=ReplicateResponse)
async def get_replicate_endpoint(
    experiment_id: uuid.UUID, replicate_label: str, user: CurrentUser, db: DbSession
) -> ReplicateResponse:
    await _get_owned_experiment(db, experiment_id, user)
    replicate = await get_replicate(db, experiment_id=experiment_id, replicate_label=replicate_label)
    if replicate is None:
        raise HTTPException(status_code=404, detail="No such replicate result")
    return ReplicateResponse.model_validate(replicate)


@router.get("/{experiment_id}/replicates", response_model=list[ReplicateResponse])
async def list_replicates_endpoint(
    experiment_id: uuid.UUID, user: CurrentUser, db: DbSession, revision_id: uuid.UUID | None = None
) -> list[ReplicateResponse]:
    """The current design's replicate result rows. Pass ``revision_id`` to
    read a superseded design's instead -- see GET /design-revisions for ids."""
    await _get_owned_experiment(db, experiment_id, user)
    replicates = await list_replicates(db, experiment_id=experiment_id, revision_id=revision_id)
    return [ReplicateResponse.model_validate(replicate) for replicate in replicates]


@router.get("/{experiment_id}/cell-summaries", response_model=list[CellSummaryResponse])
async def list_cell_summaries_endpoint(
    experiment_id: uuid.UUID, user: CurrentUser, db: DbSession, revision_id: uuid.UUID | None = None
) -> list[dict[str, Any]]:
    """Per-cell aggregates for the Cells tab: sized by factor combinations, not
    replicates, so it stays small however many replicates a design has."""
    await _get_owned_experiment(db, experiment_id, user)
    return await summarize_cells(db, experiment_id=experiment_id, revision_id=revision_id)


@router.get("/{experiment_id}/replicates.csv")
async def export_replicates_csv_endpoint(
    experiment_id: uuid.UUID, user: CurrentUser, db: DbSession,
    protocol_id: uuid.UUID | None = None,
    design_revision_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
) -> Response:
    """One row per replicate that's actually run, one column per factor_values/
    metric_values key seen across them -- see services.csv_export
    (replicates_that_ran / replicates_to_csv)."""
    experiment = await _get_owned_experiment(db, experiment_id, user)
    selection = await _factorial_analysis_selection(
        db, experiment, protocol_id=protocol_id, design_revision_id=design_revision_id,
        protocol_revision_id=protocol_revision_id,
    )
    if selection["consumption_mode"] == "per_row":
        raise HTTPException(status_code=422, detail={
            "code": "use_row_results_export",
            "message": "Per-row executions are available in the run-results.csv export.",
            "href": f"/experiments/{experiment_id}/run-results.csv",
            "link_text": "run-results.csv",
        })
    replicates = selection["replicates"]
    csv_text = replicates_to_csv(replicates_that_ran(replicates), design_spec=selection["design_spec"])
    filename = _UNSAFE_FILENAME_CHAR.sub("_", experiment.name.strip()) or "experiment"
    return Response(
        content=csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}-replicates.csv"'},
    )


class CreateArtifactRequest(BaseModel):
    name: str
    kind: str
    content: str


class ArtifactResponse(BaseModel):
    id: uuid.UUID
    experiment_id: uuid.UUID
    name: str
    kind: str
    content: str
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


@router.post("/{experiment_id}/artifacts", response_model=ArtifactResponse, status_code=201)
async def create_artifact_endpoint(
    experiment_id: uuid.UUID, body: CreateArtifactRequest, user: CurrentUser, db: DbSession
) -> ArtifactResponse:
    """A durable landing spot for anything a use case wants to keep past one
    run -- an ``analyze`` snapshot, a CSV export, or anything else -- create-
    once/append-style, never an upsert target the way a cell is (see
    ExperimentArtifact's own docstring)."""
    await _get_editable_experiment(db, experiment_id, user)
    artifact = await create_artifact(
        db, experiment_id=experiment_id, name=body.name, kind=body.kind, content=body.content
    )
    return ArtifactResponse.model_validate(artifact)


@router.get("/{experiment_id}/artifacts", response_model=list[ArtifactResponse])
async def list_artifacts_endpoint(experiment_id: uuid.UUID, user: CurrentUser, db: DbSession) -> list[ArtifactResponse]:
    await _get_owned_experiment(db, experiment_id, user)
    artifacts = await list_artifacts(db, experiment_id=experiment_id)
    return [ArtifactResponse.model_validate(a) for a in artifacts]


@router.get("/{experiment_id}/artifacts/{artifact_id}", response_model=ArtifactResponse)
async def get_artifact_endpoint(
    experiment_id: uuid.UUID, artifact_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> ArtifactResponse:
    await _get_owned_experiment(db, experiment_id, user)
    artifact = await get_artifact(db, experiment_id=experiment_id, artifact_id=artifact_id)
    if artifact is None:
        raise HTTPException(status_code=404, detail="No such artifact")
    return ArtifactResponse.model_validate(artifact)


@router.delete("/{experiment_id}/artifacts/{artifact_id}", status_code=204)
async def delete_artifact_endpoint(
    experiment_id: uuid.UUID, artifact_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> None:
    await _get_editable_experiment(db, experiment_id, user)
    artifact = await get_artifact(db, experiment_id=experiment_id, artifact_id=artifact_id)
    if artifact is None:
        raise HTTPException(status_code=404, detail="No such artifact")
    await delete_artifact(db, artifact_id=artifact_id)


# "pending" is ProtocolRun's own internal vocabulary -- the Runs tab calls a
# submitted-but-not-started run "queued". A cell with no run at all is kept
# distinct as "not_started" (see ExperimentTrial's docstring).
_RUN_STATUS_TO_TRIAL_STATUS = {"pending": "queued"}


class TrialResponse(BaseModel):
    replicate_label: str
    factor_values: dict[str, Any]
    metric_values: dict[str, Any]
    status: str
    run_id: uuid.UUID | None
    obsolete: bool
    # Finished, but an agent hit its iteration ceiling on the way -- so this
    # row is `completed` with no metric_values on purpose (see ExperimentTrial).
    truncated: bool
    error: str | None
    updated_at: datetime


@router.get("/{experiment_id}/runs", response_model=list[TrialResponse])
async def list_experiment_trials_endpoint(
    experiment_id: uuid.UUID, user: CurrentUser, db: DbSession
) -> list[TrialResponse]:
    """One row per replicate (a "trial"), not per ProtocolRun -- a replicate
    that's never been run is still a trial
    (status "not_started"), which listing ProtocolRuns alone would miss. See
    services.protocol_runs.list_experiment_trials."""
    await _get_owned_experiment(db, experiment_id, user)
    trials = await list_experiment_trials(db, experiment_id=experiment_id)
    return [
        TrialResponse(
            replicate_label=t.replicate_label,
            factor_values=t.factor_values,
            metric_values=t.metric_values,
            status=_RUN_STATUS_TO_TRIAL_STATUS.get(t.status, t.status),
            run_id=t.run_id,
            obsolete=t.obsolete,
            truncated=t.truncated,
            error=t.error,
            updated_at=t.updated_at,
        )
        for t in trials
    ]
