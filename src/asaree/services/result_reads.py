"""Bounded reads over stable execution slots and rebuildable version summaries.

No normal read consults Motoro or selects an attempt's evidence documents.
The same scope and slot query is used by reads, rollups, batch controls and exports.
"""

from __future__ import annotations

import base64
import json
import math
import re
import uuid
from dataclasses import dataclass
from typing import Any

from sqlalchemy import BigInteger, Text, and_, case, cast, false, func, literal, or_, select, true, tuple_
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, array, insert
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.experiment_design_revision import ExperimentDesignRevision
from asaree.models.factorial_cell import FactorialCell
from asaree.models.factorial_replicate_result import FactorialReplicateResult
from asaree.models.factorial_row_result import FactorialRowResult
from asaree.models.protocol import Protocol
from asaree.models.protocol_revision import ProtocolRevision
from asaree.models.protocol_run import ProtocolRun
from asaree.models.result_read_model import ResultCellRollup, ResultRefresh
from asaree.services.dataset_row_inputs import resolve_dataset_row_plan
from asaree.services.execution_selection import cell_filters, natural_label, slot_filters
from asaree.services.experiment_run_results import (
    RunResultsProjectionError,
    _node_labels,
)
from asaree.services.measurement_engine import parse_measurement_plan
from asaree.services.measurement_migration import normalize_experiment_measurement_plan
from asaree.services.metrics import METRIC_CATALOG, normalize_metrics
from asaree.services.protocol_failures import (
    MAX_FAILED_NODES,
    MAX_NODE_ERROR_LENGTH,
    MAX_RUN_ERROR_LENGTH,
    is_generic_run_error,
    summarize_node_failures,
)
from asaree.services.protocol_memory import list_saved_memory

PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
USAGE_DISTRIBUTION_METRICS = {"total_tokens", "cost_usd", "duration_seconds"}
USAGE_DISTRIBUTION_BINS = 12


@dataclass(frozen=True)
class ResultScope:
    experiment_id: uuid.UUID
    protocol_id: uuid.UUID
    protocol_revision_id: uuid.UUID | None
    design_revision_id: uuid.UUID | None
    design_spec: dict[str, Any] | None
    graph: dict[str, Any]
    versioned: bool
    row_plan: dict[str, Any] | None
    measurement_plan: dict[str, Any] | None = None
    protocol_revision: int | None = None
    design_revision: int | None = None

    @property
    def key(self) -> str:
        return f"{self.protocol_id}:{self.protocol_revision_id or 'legacy'}:{self.design_revision_id or 'none'}"

    @property
    def unit(self) -> str:
        return "row" if self.row_plan is not None else "replicate"


def runtime_metrics(scope: ResultScope) -> dict[str, dict[str, Any]]:
    """Scalar identity comes from builtin producer bindings, never a value/name."""
    catalog = {item["key"]: item for item in METRIC_CATALOG}
    definitions = {}
    for metric in normalize_metrics((scope.design_spec or {}).get("metrics")):
        key = metric.get("catalogKey")
        if metric["kind"] == "runtime" and key in catalog:
            definitions[metric["id"]] = {**metric, "key": key}
    if scope.measurement_plan:
        plan = parse_measurement_plan(normalize_experiment_measurement_plan(scope.measurement_plan, None))
        builtin = {
            identifier: output
            for binding in plan.producers
            if binding.producer_id in {"asaree.runtime", "asaree.node_runtime"}
            for output, identifier in binding.outputs.items()
        }
        definitions = {
            identifier: definition for identifier, definition in definitions.items() if identifier in builtin
        }
        for declaration in plan.metrics:
            if declaration.id not in builtin:
                continue
            if declaration.value_type == "opaque":
                definitions.pop(declaration.id, None)
                continue
            defaults = catalog.get(builtin[declaration.id], {})
            previous = definitions.get(declaration.id, {})
            definitions[declaration.id] = {
                "id": declaration.id,
                "name": declaration.name,
                "key": previous.get("key", declaration.id),
                "unit": declaration.unit or previous.get("unit") or defaults.get("unit"),
                "valueType": declaration.value_type or defaults.get("valueType", "number"),
                "aggregation": declaration.aggregation
                or previous.get("aggregation")
                or defaults.get("aggregation", "sum"),
                "direction": declaration.direction
                or previous.get("direction")
                or defaults.get("defaultDirection", "neutral"),
            }
    return definitions


def result_metrics(scope: ResultScope) -> dict[str, dict[str, Any]]:
    """Published metric identities for display and scalar cell aggregation."""
    definitions = runtime_metrics(scope)
    if scope.measurement_plan is not None:
        plan = parse_measurement_plan(normalize_experiment_measurement_plan(scope.measurement_plan, None))
        for metric in plan.metrics:
            if metric.id not in definitions:
                definitions[metric.id] = {
                    "id": metric.id, "key": metric.id, "name": metric.name,
                    # Custom declarations may accept arbitrary JSON. The compact
                    # result preview projects only actual numbers/booleans; its
                    # cell mean never casts text or structured output to a number.
                    "valueType": metric.value_type or "number",
                    "unit": metric.unit,
                    "aggregation": "mean" if metric.aggregation == "rate" else metric.aggregation or "mean",
                    "direction": metric.direction or "neutral",
                }
    else:
        for metric in normalize_metrics((scope.design_spec or {}).get("metrics")):
            if metric["id"] not in definitions:
                definitions[metric["id"]] = {
                    **metric, "key": metric["id"],
                    "valueType": metric.get("valueType", "number"),
                    "aggregation": metric.get("aggregation", "mean"),
                    "direction": metric.get("direction", "neutral"),
                }
    for definition in definitions.values():
        if definition.get("aggregation") == "rate":
            definition["aggregation"] = "mean"
    return definitions


def cell_predicates(scope: ResultScope) -> list[Any]:
    """A publication's declared cohort cannot grow with its additive revision.

    Legacy/imported designs without declarations retain revision-based scope.
    Factor comparisons use original JSON types and never enumerate combinations.
    """
    factors = (scope.design_spec or {}).get("factors")
    if not scope.versioned or not isinstance(factors, list) or not factors:
        return []
    predicates: list[Any] = []
    names = []
    for factor in factors:
        if not isinstance(factor, dict):
            return [false()]
        name, levels = factor.get("name"), factor.get("levels")
        if not isinstance(name, str) or not isinstance(levels, list) or not levels:
            return [false()]
        names.append(name)
        predicates.append(
            FactorialCell.factor_values[name].in_(
                [cast(literal(json.dumps(level, allow_nan=False)), JSONB) for level in levels]
            )
        )
    predicates.append(
        FactorialCell.factor_values.op("-")(cast(array(names), ARRAY(Text))) == cast(literal("{}"), JSONB)
    )
    return predicates


def parent_predicates(scope: ResultScope) -> list[Any]:
    if not cell_predicates(scope):
        return []
    count = (scope.design_spec or {}).get("replicates", 1)
    return (
        [FactorialReplicateResult.replicate_number <= count]
        if isinstance(count, int) and count > 0
        else [false()]
    )


async def resolve_result_scope(
    db: AsyncSession,
    *,
    experiment_id: uuid.UUID,
    protocol_id: uuid.UUID | None = None,
    protocol_revision_id: uuid.UUID | None = None,
    design_revision_id: uuid.UUID | None = None,
    use_current_publication: bool = True,
) -> ResultScope:
    statement = select(Protocol.id, Protocol.published_revision_id).where(Protocol.experiment_id == experiment_id)
    if protocol_id is not None:
        statement = statement.where(Protocol.id == protocol_id)
    protocols = (await db.execute(statement.limit(2))).all()
    if not protocols:
        raise RunResultsProjectionError("protocol_not_found")
    if len(protocols) > 1:
        raise RunResultsProjectionError("ambiguous_protocol")
    selected_protocol_id, current_publication = protocols[0]
    publication_id = (protocol_revision_id or current_publication) if use_current_publication else protocol_revision_id
    publication = None
    if publication_id is not None:
        publication = await db.scalar(
            select(ProtocolRevision).where(
                ProtocolRevision.id == publication_id,
                ProtocolRevision.protocol_id == selected_protocol_id,
            )
        )
        if publication is None:
            raise RunResultsProjectionError("protocol_revision_not_found")
    versioned = publication is not None and publication.experiment_snapshot is not None
    if versioned:
        assert publication is not None and publication.experiment_snapshot is not None
        if design_revision_id is not None and design_revision_id != publication.design_revision_id:
            raise RunResultsProjectionError("design_does_not_belong_to_experiment_version")
        design_revision_id = publication.design_revision_id
    revision_query = select(ExperimentDesignRevision).where(
        ExperimentDesignRevision.experiment_id == experiment_id,
    )
    if design_revision_id is not None:
        revision_query = revision_query.where(ExperimentDesignRevision.id == design_revision_id)
    else:
        revision_query = revision_query.where(ExperimentDesignRevision.superseded_at.is_(None))
    revision = None if versioned and design_revision_id is None else await db.scalar(revision_query)
    if design_revision_id is not None and revision is None:
        raise RunResultsProjectionError("design_revision_not_found")
    design = revision.design_spec if revision else None
    if versioned:
        assert publication is not None and publication.experiment_snapshot is not None
        design = publication.experiment_snapshot.get("design_spec")
    graph = publication.graph if publication is not None and isinstance(publication.graph, dict) else {}
    return ResultScope(
        experiment_id,
        selected_protocol_id,
        publication_id,
        revision.id if revision else None,
        design,
        graph,
        versioned,
        resolve_dataset_row_plan(graph) if publication is not None else None,
        publication.experiment_snapshot.get("measurement_plan")
        if versioned and publication and publication.experiment_snapshot
        else None,
        protocol_revision=publication.revision if publication else None,
        design_revision=revision.revision if revision else None,
    )


def legacy_flag(scope: ResultScope) -> Any:
    """Whether pre-versioning (legacy) runs can match, as a SQL constant.

    Written into the statement, never bound as a parameter: Postgres folds a
    constant away even in a generic plan, so ``replicate_result_id = x OR (false
    AND ...)`` keeps using the per-replicate index. Bound, a reused connection's
    generic plan couldn't simplify the OR and scanned every run of the design
    for each slot -- the summary rebuild of a 15,786-run experiment went from
    0.4 s to 66 s mid-batch.
    """
    return false() if scope.versioned else true()


def slot_query(scope: ResultScope, *, cutoff: Any = None) -> Any:
    """One current execution per stable slot, including slots never attempted.

    Lateral lookup uses the slot/version indexes; no client-sized IN lists or full
    JSON documents participate. Legacy label fallback also matches factor values.
    """
    cell, parent, run, row = FactorialCell, FactorialReplicateResult, ProtocolRun, FactorialRowResult
    base = (
        select(
            cell.id.label("cell_id"),
            cell.cell_label,
            cell.factor_values,
            parent.id.label("replicate_id"),
            parent.replicate_label,
            parent.replicate_number,
        )
        .select_from(cell)
        .join(parent, parent.cell_id == cell.id)
        .where(
            cell.experiment_id == scope.experiment_id,
            cell.design_revision_id == scope.design_revision_id,
            *cell_predicates(scope),
            *parent_predicates(scope),
        )
    )
    if scope.unit == "row":
        base = (
            base.join(row, row.replicate_result_id == parent.id)
            .where(
                row.protocol_revision_id == scope.protocol_revision_id,
            )
            .add_columns(
                row.id.label("slot_id"),
                row.id.label("row_result_id"),
                row.row_index,
                row.dataset_id,
                row.raw_sha256,
            )
        )
        match = run.row_result_id == row.id
    else:
        base = base.add_columns(
            parent.id.label("slot_id"),
            literal(None).label("row_result_id"),
            cast(literal(None), BigInteger).label("row_index"),
            literal(None).label("dataset_id"),
            literal(None).label("raw_sha256"),
        )
        match = and_(
            run.row_result_id.is_(None),
            or_(
                run.replicate_result_id == parent.id,
                and_(
                    run.replicate_result_id.is_(None),
                    legacy_flag(scope),
                    run.replicate_label == parent.replicate_label,
                    run.factor_values == cell.factor_values,
                ),
            ),
        )
    latest = (
        select(
            run.id.label("run_id"),
            run.status,
            run.created_at,
            run.updated_at,
            run.started_at,
            run.completed_at,
            func.left(run.error, MAX_RUN_ERROR_LENGTH).label("error"),
            run.result_summary,
            run.usage_summary,
        )
        .where(
            run.protocol_id == scope.protocol_id,
            or_(
                run.design_revision_id == scope.design_revision_id,
                and_(legacy_flag(scope), run.design_revision_id.is_(None)),
            ),
            run.protocol_revision_id == scope.protocol_revision_id,
            match,
            run.is_test_run.is_(False),
            run.target_node_id.is_(None),
            run.created_at <= cutoff if cutoff is not None else true(),
        )
        .order_by(run.created_at.desc(), run.id.desc())
        .limit(1)
        .correlate(cell, parent, row)
        .lateral("latest")
    )
    imported = and_(
        true() if not scope.versioned and scope.unit == "replicate" else false(),
        parent.metric_values.is_not(None),
        func.jsonb_typeof(parent.metric_values) == "object",
        parent.metric_values != cast(literal("{}"), JSONB),
        or_(parent.run_id.is_(None), ~select(ProtocolRun.id).where(ProtocolRun.id == parent.run_id).exists()),
    )
    status = func.coalesce(latest.c.status, case((imported, "completed"), else_="not_started"))
    return base.outerjoin(latest, true()).add_columns(
        latest.c.run_id,
        status.label("status"),
        latest.c.created_at,
        latest.c.updated_at,
        latest.c.started_at,
        latest.c.completed_at,
        latest.c.error,
        func.coalesce(latest.c.result_summary, cast(literal("{}"), JSONB)).label("result"),
        latest.c.usage_summary.label("usage"),
    )


def encode_cursor(scope: ResultScope, kind: str, position: list[Any], filters: dict[str, Any]) -> str:
    document = {"scope": scope.key, "kind": kind, "position": position, "filters": filters}
    return base64.urlsafe_b64encode(json.dumps(document, separators=(",", ":")).encode()).decode()


def decode_cursor(cursor: str | None, scope: ResultScope, kind: str, filters: dict[str, Any]) -> list[Any] | None:
    if cursor is None:
        return None
    if len(cursor) > 2048:
        raise ValueError("invalid_cursor")
    try:
        document = json.loads(base64.b64decode(cursor, altchars=b"-_", validate=True))
        if document["scope"] != scope.key or document["kind"] != kind or document["filters"] != filters:
            raise ValueError("cursor_scope_mismatch")
        position = document["position"]
        if not isinstance(position, list):
            raise ValueError("invalid_cursor")
        return position
    except (KeyError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError("invalid_cursor") from exc


def page_size(size: int) -> int:
    if not 1 <= size <= MAX_PAGE_SIZE:
        raise ValueError("invalid_page_size")
    return size


async def request_refresh(db: AsyncSession, scope: ResultScope) -> None:
    await db.execute(
        insert(ResultRefresh)
        .values(
            scope_key=scope.key,
            protocol_id=scope.protocol_id,
            protocol_revision_id=scope.protocol_revision_id,
            design_revision_id=scope.design_revision_id,
            generation=1,
            processed_generation=0,
        )
        .on_conflict_do_nothing(index_elements=[ResultRefresh.scope_key])
    )


async def read_summary(db: AsyncSession, scope: ResultScope) -> dict[str, Any]:
    refresh = await db.get(ResultRefresh, scope.key)
    if refresh is None:
        await request_refresh(db, scope)
    elif (refresh.summary is not None
          and (refresh.summary.get("cell_result_details_version") != 2 or "metric_totals" not in refresh.summary)
          and refresh.generation == refresh.processed_generation):
        # Older cached summaries need one rebuild to acquire new overview fields.
        refresh.generation += 1
        await db.flush()
    metrics = list(result_metrics(scope).values())
    connected = {edge.get("source") for edge in scope.graph.get("edges", [])}
    datasets = {}
    for node in scope.graph.get("nodes", []):
        config = (node.get("data") or {}).get("config") or {}
        if (node.get("type") == "dataset" and node.get("id") in connected
                and config.get("enabled") is not False and config.get("dataset_id")):
            identifier = str(config["dataset_id"])
            datasets[identifier] = {"id": identifier, "name": config.get("dataset_name") or "Dataset"}
    return {
        "scope_key": scope.key,
        "unit": scope.unit,
        "protocol_id": str(scope.protocol_id),
        "protocol_revision_id": str(scope.protocol_revision_id) if scope.protocol_revision_id else None,
        "design_revision_id": str(scope.design_revision_id) if scope.design_revision_id else None,
        "ready": bool(refresh and refresh.summary is not None),
        "generation": refresh.processed_generation if refresh else 0,
        "change_id": refresh.generation if refresh else 1,
        "refreshing": refresh is None or refresh.generation != refresh.processed_generation,
        "updated_at": refresh.updated_at if refresh else None,
        "design_spec": scope.design_spec,
        "metric_types": {
            metric["key"]: metric["valueType"] for metric in metrics if metric["aggregation"] in {"mean", "sum"}
        },
        "metric_labels": {metric["key"]: metric["name"] for metric in metrics},
        "metric_units": {metric["key"]: metric.get("unit") for metric in metrics},
        "metric_aggregations": {metric["key"]: metric["aggregation"] for metric in metrics},
        "metric_directions": {metric["key"]: metric["direction"] for metric in metrics},
        **(refresh.summary if refresh and refresh.summary is not None else {}),
        "protocol_revision": scope.protocol_revision,
        "design_revision": scope.design_revision,
        "datasets": list(datasets.values()),
        # Compatibility fields are inert, even while an old summary is cached.
        "primary_metric": None,
        "primary_metric_direction": None,
        "best_cell": None,
    }


def execution_search_selection(search: str, row_mode: bool) -> tuple[Any, int | None]:
    """Match displayed numbers exactly and labels/IDs literally; rows are one-based in the UI."""
    value = search.strip()
    if not value:
        return true(), None
    numbered = re.fullmatch(r"(?:(replicate|(?:source\s+)?row)\s*#?\s*)?#?(\d+)", value, re.IGNORECASE)
    if numbered:
        prefix, digits = numbered.groups()
        number = int(digits)
        if not 1 <= number <= 2147483647:
            return false(), None
        is_row = prefix is not None and "row" in prefix.lower()
        parent_match = false() if is_row else FactorialReplicateResult.replicate_number == number
        row_index = number - 1 if row_mode and (prefix is None or is_row) else None
        return parent_match, row_index
    pattern = "%" + value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    return or_(FactorialReplicateResult.replicate_label.ilike(pattern, escape="\\"),
               cast(FactorialReplicateResult.id, Text).ilike(pattern, escape="\\")), None


async def read_executions(
    db: AsyncSession,
    scope: ResultScope,
    *,
    cursor: str | None = None,
    limit: int = PAGE_SIZE,
    cell_id: uuid.UUID | None = None,
    replicate_id: uuid.UUID | None = None,
    status: str | None = None,
    search: str = '',
    execution_search: str = '',
    factors: dict[str, Any] | None = None,
    sort_metric: str | None = None,
    sort_direction: str = "asc",
    usage_metric: str | None = None,
    usage_min: float | None = None,
    usage_max: float | None = None,
    usage_upper_inclusive: bool = False,
) -> dict[str, Any]:
    if sort_metric is not None and sort_metric not in USAGE_DISTRIBUTION_METRICS:
        raise ValueError("unsupported_usage_metric")
    if sort_direction not in {"asc", "desc"}:
        raise ValueError("invalid_sort_direction")
    if usage_metric is not None:
        if usage_metric not in USAGE_DISTRIBUTION_METRICS:
            raise ValueError("unsupported_usage_metric")
        if (usage_min is None or usage_max is None
                or not all(math.isfinite(value) and value >= 0 for value in (usage_min, usage_max))
                or usage_max < usage_min):
            raise ValueError("invalid_usage_range")
    elif usage_min is not None or usage_max is not None or usage_upper_inclusive:
        raise ValueError("usage_metric_required")
    filters = {
        "cell_id": str(cell_id) if cell_id else None,
        "replicate_id": str(replicate_id) if replicate_id else None,
        "status": status, "search": search, "factors": factors or {},
    }
    if execution_search.strip():
        filters["execution_search"] = execution_search.strip()
    if sort_metric is not None:
        filters.update(sort_metric=sort_metric, sort_direction=sort_direction)
    if usage_metric is not None:
        filters.update(usage_metric=usage_metric, usage_min=usage_min, usage_max=usage_max,
                       usage_upper_inclusive=usage_upper_inclusive)
    refresh = await db.get(ResultRefresh, scope.key) if scope.unit == "row" else None
    row_count = (refresh.summary or {}).get("source_row_count") if refresh else None
    if (scope.unit == "row" and row_count is not None and status in {None, "not_started"}
            and sort_metric is None and usage_metric is None):
        page = await _read_row_window(db, scope, int(row_count), filters, cursor, page_size(limit))
        await enrich_run_errors(db, scope, page["items"])
        return page
    position = decode_cursor(cursor, scope, "executions", filters)
    query = slot_query(scope)
    query = query.where(*cell_filters(FactorialCell, search, factors))
    if cell_id is not None:
        query = query.where(FactorialCell.id == cell_id)
    if replicate_id is not None:
        query = query.where(FactorialReplicateResult.id == replicate_id)
    if execution_search.strip():
        parent_match, row_index = execution_search_selection(execution_search, scope.unit == "row")
        query = query.where(or_(parent_match, FactorialRowResult.row_index == row_index)
                            if row_index is not None else parent_match)
    slots = query.subquery("slots")
    statement = select(slots).where(*slot_filters(slots, status))
    if usage_metric is not None:
        value = execution_usage_value(slots, usage_metric)
        statement = statement.where(slots.c.status == "completed", value >= usage_min,
                                    value <= usage_max if usage_upper_inclusive else value < usage_max)
    if sort_metric is not None:
        value = execution_usage_value(slots, sort_metric)
        statement = statement.where(value.is_not(None))
    count_statement = select(func.count()).select_from(statement.subquery())
    label_order = natural_label(slots.c.cell_label)
    # Keep cells together, then order replicates numerically and rows by source position.
    row_order = func.coalesce(cast(slots.c.row_index, BigInteger), -1)
    orders = (label_order, slots.c.cell_id, slots.c.replicate_number, row_order, cast(slots.c.slot_id, Text))
    if sort_metric is not None:
        sort_value = execution_usage_value(slots, sort_metric)
        if sort_direction == "desc":
            sort_value = -sort_value
        statement = statement.add_columns(sort_value.label("sort_value"))
        orders = (sort_value, *orders)
    if position is not None:
        if len(position) != (6 if sort_metric else 5):
            raise ValueError("invalid_cursor")
        base_position = position[1:] if sort_metric else position
        comparison = (base_position[0], uuid.UUID(base_position[1]),
                      base_position[2], base_position[3], base_position[4])
        if sort_metric:
            comparison = (position[0], *comparison)
        statement = statement.where(tuple_(*orders) > comparison)
    total = int(await db.scalar(count_statement) or 0)
    rows = (await db.execute(statement.add_columns(label_order.label("label_order")).order_by(*orders)
                             .limit(page_size(limit) + 1))).mappings().all()
    last = rows[limit - 1] if len(rows) > limit else None
    items = [execution_payload(dict(row)) for row in rows[:limit]]
    await enrich_run_errors(db, scope, items)
    return {
        "items": items,
        "total": total,
        "next_cursor": encode_cursor(scope, "executions", ([last["sort_value"]] if sort_metric else []) + [
            last["label_order"], str(last["cell_id"]), last["replicate_number"],
            last["row_index"] if last["row_index"] is not None else -1, str(last["slot_id"])], filters)
        if last is not None else None,
    }


async def _read_row_window(
    db: AsyncSession, scope: ResultScope, row_count: int, filters: dict[str, Any], cursor: str | None, limit: int
) -> dict[str, Any]:
    """Read bounded parent/row windows without expanding the design × source product."""
    position = decode_cursor(cursor, scope, "row_executions", filters)
    if position is not None and (len(position) != 5 or not 0 <= int(position[4]) < row_count):
        raise ValueError("invalid_cursor")
    if row_count == 0:
        return {"items": [], "next_cursor": None, "total": 0}
    parent, cell = FactorialReplicateResult, FactorialCell
    label_order = natural_label(cell.cell_label)
    orders = (label_order, cell.id, parent.replicate_number, parent.id)
    parents = select(
        parent.id.label("replicate_id"), parent.replicate_label, parent.replicate_number,
        cell.id.label("cell_id"), cell.cell_label, cell.factor_values, label_order.label("label_order")
    ).join(cell).where(cell.experiment_id == scope.experiment_id,
                       cell.design_revision_id == scope.design_revision_id,
                       *cell_predicates(scope), *parent_predicates(scope),
                       *cell_filters(cell, filters["search"], filters["factors"]))
    if filters["cell_id"]:
        parents = parents.where(cell.id == uuid.UUID(filters["cell_id"]))
    if filters["replicate_id"]:
        parents = parents.where(parent.id == uuid.UUID(filters["replicate_id"]))
    search = filters.get("execution_search", "")
    parent_match, target_row = execution_search_selection(search, True)
    target_row = target_row if target_row is not None and target_row < row_count else None
    wanted_count = literal(row_count)
    if search:
        if target_row is None:
            parents = parents.where(parent_match)
        else:
            parents = parents.add_columns(parent_match.label("matches_execution_search"))
            wanted_count = case((parent_match, row_count), else_=1)
    if filters["status"] == "not_started":
        slots = slot_query(scope).subquery("attempted_rows")
        attempted_query = select(func.count()).select_from(slots).where(
            slots.c.replicate_id == parent.id, slots.c.status != "not_started",
            slots.c.row_index >= 0, slots.c.row_index < row_count)
        if search and target_row is not None:
            attempted_query = attempted_query.where(or_(parent_match, slots.c.row_index == target_row))
        attempted = attempted_query.correlate(parent).scalar_subquery()
        parents = parents.where(attempted < wanted_count)
        remaining = parents.with_only_columns(
            func.greatest(wanted_count - attempted, 0).label("remaining"), maintain_column_froms=True).subquery()
        count_statement = select(func.coalesce(func.sum(remaining.c.remaining), 0))
    else:
        wanted = parents.with_only_columns(wanted_count.label("wanted"), maintain_column_froms=True).subquery()
        count_statement = select(func.coalesce(func.sum(wanted.c.wanted), 0))
    total = int(await db.scalar(count_statement) or 0)
    if position:
        parents = parents.where(tuple_(*orders) >= (
            position[0], uuid.UUID(position[1]), position[2], uuid.UUID(position[3])))
    # The cursor's parent may have no remaining rows, so allow one extra parent.
    records = (await db.execute(parents.order_by(*orders).limit(limit + 2))).mappings().all()
    candidates = []
    for record in records:
        start = int(position[4]) + 1 if position and str(record["replicate_id"]) == position[3] else 0
        needed = limit + 1 - len(candidates)
        if search and target_row is not None and not record["matches_execution_search"]:
            if target_row < start:
                continue
            if filters["status"] == "not_started":
                indices = await _unstarted_row_indices(
                    db, scope, record["replicate_id"], target_row, target_row + 1, needed
                )
            else:
                indices = [target_row]
        elif filters["status"] == "not_started":
            indices = await _unstarted_row_indices(db, scope, record["replicate_id"], start, row_count, needed)
        else:
            indices = range(start, min(row_count, start + needed))
        candidates.extend({**dict(record), "row_index": index} for index in indices)
        if len(candidates) > limit:
            break
    pairs = [(item["replicate_id"], item["row_index"]) for item in candidates]
    existing = (await db.execute(slot_query(scope).where(
        tuple_(parent.id, FactorialRowResult.row_index).in_(pairs)))).mappings().all() if pairs else []
    by_slot = {(row["replicate_id"], row["row_index"]): dict(row) for row in existing}
    items = []
    for candidate in candidates[:limit]:
        pair = (candidate["replicate_id"], candidate["row_index"])
        items.append(execution_payload(by_slot.get(pair) or {
            **candidate, "slot_id": f"unplanned:{pair[0]}:{pair[1]}",
            "dataset_id": scope.row_plan["driver_dataset_id"] if scope.row_plan else None,
            "status": "not_started", "result": {},
        }))
    last = candidates[limit - 1] if len(candidates) > limit else None
    return {"items": items, "total": total, "next_cursor": encode_cursor(scope, "row_executions", [
        last["label_order"], str(last["cell_id"]), last["replicate_number"],
        str(last["replicate_id"]), last["row_index"]], filters) if last else None}


async def _unstarted_row_indices(
    db: AsyncSession, scope: ResultScope, replicate_id: uuid.UUID, start: int, row_count: int, limit: int
) -> list[int]:
    # Find gaps between attempted rows, then expand only the first page of gaps.
    # A million-row source with no attempts generates at most limit² indices.
    actual = slot_query(scope).where(FactorialReplicateResult.id == replicate_id).subquery("actual_rows")
    occupied = select(actual.c.row_index.label("index")).where(
        actual.c.row_index >= start, actual.c.row_index < row_count, actual.c.status != "not_started")
    boundaries = select(literal(start - 1).label("index")).union_all(occupied).subquery("boundaries")
    gaps = select((boundaries.c.index + 1).label("start"),
                  func.lead(boundaries.c.index, 1, row_count).over(order_by=boundaries.c.index).label("stop")
                  ).subquery("gaps")
    page = select(gaps).where(gaps.c.start < gaps.c.stop).order_by(gaps.c.start).limit(limit).subquery("gap_page")
    indices = func.generate_series(page.c.start, func.least(page.c.stop - 1, page.c.start + limit - 1)
                                   ).table_valued("row_index").render_derived().lateral()
    return list(await db.scalars(select(indices.c.row_index).select_from(page).join(indices, true())
                                 .order_by(indices.c.row_index).limit(limit)))


def execution_payload(row: dict[str, Any]) -> dict[str, Any]:
    return {
        **{
            key: str(row[key]) if row.get(key) is not None else None
            for key in ("slot_id", "cell_id", "replicate_id", "row_result_id", "run_id", "dataset_id")
        },
        **{
            key: row.get(key)
            for key in (
                "cell_label",
                "factor_values",
                "replicate_label",
                "replicate_number",
                "row_index",
                "raw_sha256",
                "status",
                "error",
                "updated_at",
            )
        },
        "result": row.get("result") or {},
        "usage": row.get("usage"),
    }


def cell_numbers_query(scope: ResultScope):
    """Number the full version before applying browser filters or pagination."""
    ordering = (natural_label(FactorialCell.cell_label), FactorialCell.id)
    return select(FactorialCell.id.label("cell_id"), func.row_number().over(
        order_by=ordering).label("cell_number"),
        func.lag(FactorialCell.id).over(order_by=ordering).label("previous_cell_id"),
        func.lead(FactorialCell.id).over(order_by=ordering).label("next_cell_id")
    ).where(FactorialCell.experiment_id == scope.experiment_id,
            FactorialCell.design_revision_id == scope.design_revision_id,
            *cell_predicates(scope)).subquery("cell_numbers")


def cell_attempt_usage_query(scope: ResultScope, cell_ids: list[uuid.UUID]) -> Any:
    """Sum compact attempt usage for a bounded page of cells in one query."""
    cell, parent, run = FactorialCell, FactorialReplicateResult, ProtocolRun
    match = or_(
        run.replicate_result_id == parent.id,
        and_(
            run.replicate_result_id.is_(None), legacy_flag(scope),
            run.replicate_label == parent.replicate_label,
            run.factor_values == cell.factor_values,
        ),
    )
    keys = ("cost_usd", "input_tokens", "output_tokens", "total_tokens", "duration_seconds", "agent_run_count")
    return (
        select(cell.id.label("cell_id"), *[
            func.sum(run.usage_summary[key].as_float()).label(key) for key in keys
        ])
        .select_from(cell)
        .join(parent, parent.cell_id == cell.id)
        .join(run, match)
        .where(
            cell.id.in_(cell_ids), cell.experiment_id == scope.experiment_id,
            cell.design_revision_id == scope.design_revision_id,
            *cell_predicates(scope), *parent_predicates(scope),
            run.protocol_id == scope.protocol_id,
            run.protocol_revision_id == scope.protocol_revision_id,
            or_(run.design_revision_id == scope.design_revision_id,
                and_(legacy_flag(scope), run.design_revision_id.is_(None))),
            run.row_result_id.is_not(None) if scope.unit == "row" else run.row_result_id.is_(None),
            run.is_test_run.is_(False), run.target_node_id.is_(None),
        )
        .group_by(cell.id)
    )


def completed_replicates_query(scope: ResultScope, cell_ids: list[uuid.UUID], expected_rows: int) -> Any:
    """A row-mode replicate completes only when every planned row has completed."""
    slots = slot_query(scope).subquery("replicate_progress_slots")
    completed = (
        select(slots.c.cell_id, slots.c.replicate_id)
        .where(slots.c.cell_id.in_(cell_ids))
        .group_by(slots.c.cell_id, slots.c.replicate_id)
        .having(func.count() == expected_rows,
                func.count().filter(slots.c.status == "completed") == expected_rows)
        .subquery("completed_replicates")
    )
    return select(completed.c.cell_id, func.count().label("completed")).group_by(completed.c.cell_id)


async def read_cells(
    db: AsyncSession,
    scope: ResultScope,
    *,
    cursor: str | None = None,
    limit: int = PAGE_SIZE,
    search: str = '',
    status: str | None = None,
    result_status: str | None = None,
    factors: dict[str, Any] | None = None,
    include_all_attempt_usage: bool = False,
) -> dict[str, Any]:
    filters = {"search": search, "status": status, "result_status": result_status, "factors": factors or {}}
    position = decode_cursor(cursor, scope, "cells", filters)
    cached = ResultCellRollup
    numbers = cell_numbers_query(scope)
    statement = (
        select(FactorialCell.id, FactorialCell.cell_label, FactorialCell.factor_values,
               cached.data, numbers.c.cell_number)
        .join(numbers, numbers.c.cell_id == FactorialCell.id)
        .outerjoin(cached, and_(cached.cell_id == FactorialCell.id, cached.scope_key == scope.key))
        .where(FactorialCell.experiment_id == scope.experiment_id,
               FactorialCell.design_revision_id == scope.design_revision_id,
               *cell_predicates(scope), *cell_filters(FactorialCell, search, factors))
    )
    if status:
        matching = slot_query(scope).subquery("matching_slots")
        has_match = select(matching.c.slot_id).where(
            matching.c.cell_id == FactorialCell.id, *slot_filters(matching, status)).exists()
        if scope.unit == "row" and status == "not_started":
            refresh = await db.get(ResultRefresh, scope.key)
            expected_rows = (refresh.summary or {}).get("source_row_count", 0) if refresh else 0
            actual_rows = select(func.count()).select_from(matching).where(
                matching.c.cell_id == FactorialCell.id).scalar_subquery()
            parents = select(func.count()).select_from(FactorialReplicateResult).where(
                FactorialReplicateResult.cell_id == FactorialCell.id, *parent_predicates(scope)).scalar_subquery()
            has_match = or_(has_match, actual_rows < parents * expected_rows)
        statement = statement.where(has_match)
    if result_status:
        statement = statement.where(cached.data["result_status"].astext == result_status)
    order_value = natural_label(FactorialCell.cell_label)
    count_statement = select(func.count()).select_from(statement.subquery())
    if position is not None:
        if len(position) != 2:
            raise ValueError("invalid_cursor")
        statement = statement.where(tuple_(order_value, FactorialCell.id) > (position[0], uuid.UUID(position[1])))
    total = int(await db.scalar(count_statement) or 0)
    rows = (await db.execute(statement.add_columns(order_value.label("order_value"))
                             .order_by(order_value, FactorialCell.id).limit(page_size(limit) + 1))).mappings().all()
    items = []
    for row in rows[:limit]:
        item = {"cell_id": str(row["id"]), "cell_label": row["cell_label"],
                "factor_values": row["factor_values"] or {}, **(row["data"] or {})}
        item.pop("primary_rank", None)
        item["cell_number"] = row["cell_number"]
        items.append(item)
    if items and scope.unit == "row":
        refresh = await db.get(ResultRefresh, scope.key)
        expected_rows = (refresh.summary or {}).get("source_row_count") if refresh else None
        completed_by_cell = {}
        if expected_rows is not None and expected_rows > 0:
            progress = (await db.execute(completed_replicates_query(
                scope, [uuid.UUID(item["cell_id"]) for item in items], expected_rows,
            ))).mappings().all()
            completed_by_cell = {str(row["cell_id"]): row["completed"] for row in progress}
        for item in items:
            item["completed_replicate_count"] = (
                completed_by_cell.get(item["cell_id"], 0) if expected_rows is not None else None
            )
    if include_all_attempt_usage and items:
        usage_rows = (await db.execute(cell_attempt_usage_query(
            scope, [uuid.UUID(item["cell_id"]) for item in items],
        ))).mappings().all()
        by_cell = {str(row["cell_id"]): {key: value for key, value in row.items() if key != "cell_id"}
                   for row in usage_rows}
        for item in items:
            item["all_attempt_usage"] = by_cell.get(item["cell_id"])
    return {
        "items": items,
        "total": total,
        "next_cursor": encode_cursor(scope, "cells", [
            rows[limit - 1]["order_value"], str(rows[limit - 1]["id"])], filters) if len(rows) > limit else None,
    }


def execution_usage_value(slots: Any, metric: str) -> Any:
    """The histogram, range filters and ordering share the same numeric contract."""
    if metric not in USAGE_DISTRIBUTION_METRICS:
        raise ValueError("unsupported_usage_metric")
    numeric = case((func.jsonb_typeof(slots.c.usage[metric]) == "number", slots.c.usage[metric].as_float()))
    return case((numeric >= 0, numeric))


def usage_distribution_query(scope: ResultScope, cell_id: uuid.UUID, metric: str) -> Any:
    """Fixed-size histogram of completed slots' latest attempts; never fetch evidence."""
    slots = slot_query(scope).where(FactorialCell.id == cell_id).subquery("usage_slots")
    value = execution_usage_value(slots, metric)
    values = select(value.label("value")).where(slots.c.status == "completed").cte("usage_values")
    stats = select(
        func.count().label("completed_count"),
        func.count(values.c.value).label("count"),
        func.min(values.c.value).label("minimum"),
        func.max(values.c.value).label("maximum"),
        func.percentile_cont(0.25).within_group(values.c.value).label("p25"),
        func.percentile_cont(0.5).within_group(values.c.value).label("median"),
        func.percentile_cont(0.75).within_group(values.c.value).label("p75"),
    ).select_from(values).cte("usage_stats")
    # Compare the same boundaries returned to the client. floor(normalized_value)
    # can put an exact floating-point boundary in a different bin than range filtering.
    ranged_bucket = case(*[
        (values.c.value >= stats.c.minimum
         + (stats.c.maximum - stats.c.minimum) * index / USAGE_DISTRIBUTION_BINS, index)
        for index in reversed(range(1, USAGE_DISTRIBUTION_BINS))
    ], else_=0)
    bucket = case((stats.c.maximum > stats.c.minimum, ranged_bucket), else_=0).label("bucket")
    buckets = select(bucket, func.count().label("bin_count")).select_from(values).join(stats, true()).where(
        values.c.value.is_not(None)
    ).group_by(bucket).subquery("usage_buckets")
    return select(stats, buckets.c.bucket, buckets.c.bin_count).select_from(stats).outerjoin(
        buckets, true()
    ).order_by(buckets.c.bucket)


async def read_usage_distribution(
    db: AsyncSession, scope: ResultScope, *, cell_id: uuid.UUID, metric: str
) -> dict[str, Any]:
    query = usage_distribution_query(scope, cell_id, metric)
    exists = await db.scalar(select(FactorialCell.id).where(
        FactorialCell.id == cell_id, FactorialCell.experiment_id == scope.experiment_id,
        FactorialCell.design_revision_id == scope.design_revision_id, *cell_predicates(scope),
    ))
    if exists is None:
        raise RunResultsProjectionError("cell_not_found")
    rows = (await db.execute(query)).mappings().all()
    stats = rows[0]
    result = {key: stats[key] for key in ("completed_count", "count", "minimum", "maximum", "p25", "median", "p75")}
    bins = []
    if stats["count"]:
        lower, upper = stats["minimum"], stats["maximum"]
        size = USAGE_DISTRIBUTION_BINS if upper > lower else 1
        counts = {row["bucket"]: row["bin_count"] for row in rows}
        for index in range(size):
            bins.append({
                "lower": lower + (upper - lower) * index / size,
                "upper": upper if index == size - 1 else lower + (upper - lower) * (index + 1) / size,
                "upper_inclusive": index == size - 1,
                "count": counts.get(index, 0),
            })
    return {"metric": metric, "unit": scope.unit, **result, "bins": bins}


async def read_factor_options(db: AsyncSession, scope: ResultScope) -> dict[str, Any]:
    pairs = func.jsonb_each(FactorialCell.factor_values).table_valued('key', 'value').lateral()
    rows = (await db.execute(select(pairs.c.key, pairs.c.value).select_from(FactorialCell).join(pairs, true()).where(
        FactorialCell.experiment_id == scope.experiment_id,
        FactorialCell.design_revision_id == scope.design_revision_id, *cell_predicates(scope)
    ).distinct().order_by(pairs.c.key, pairs.c.value).limit(1001))).all()
    options: dict[str, list[Any]] = {}
    for key, value in rows[:1000]:
        options.setdefault(key, []).append(value)
    return {'factors': options, 'truncated': len(rows) > 1000}


def metric_observations_query(
    scope: ResultScope, metric_id: str, cell_ids: list[uuid.UUID], *, offset: int, limit: int,
) -> Any:
    """Page slots per cell before projecting one bounded observation from evidence.

    The slot query supplies publication scope and latest-attempt identity. Never
    load full attempt documents or infer an unavailable value from usage totals.
    """
    slots = slot_query(scope).subquery("metric_slots")
    ordering = (slots.c.replicate_number, func.coalesce(slots.c.row_index, -1), slots.c.slot_id)
    ranked = select(
        slots.c.cell_id, slots.c.slot_id, slots.c.replicate_label, slots.c.replicate_number,
        slots.c.row_index, slots.c.run_id, slots.c.status.label("execution_status"),
        slots.c.result["truncated"].as_boolean().label("truncated"),
        slots.c.result["evaluation_state"].astext.label("evaluation_state"),
        func.count().over(partition_by=slots.c.cell_id).label("total"),
        func.row_number().over(partition_by=slots.c.cell_id, order_by=ordering).label("position"),
    ).where(slots.c.cell_id.in_(cell_ids)).subquery("ranked_metric_slots")
    page = select(ranked).where(ranked.c.position > offset, ranked.c.position <= offset + limit).subquery("metric_page")
    document = ProtocolRun.attempt_result["measurement"]["observations"]
    observations = func.jsonb_array_elements(case(
        (func.jsonb_typeof(document) == "array", document), else_=cast(literal("[]"), JSONB),
    )).table_valued("value").lateral("metric_observations")
    observation = cast(observations.c.value, JSONB)
    selected = select(observation.label("observation")).select_from(observations).where(
        observation["metric_id"].astext == metric_id,
    ).limit(1).correlate(ProtocolRun).lateral("selected_observation")
    value = cast(selected.c.observation["value"], Text)
    return select(
        page,
        selected.c.observation["status"].astext.label("status"),
        func.left(value, 4096).label("value_preview"),
        (func.length(value) > 4096).label("value_truncated"),
        func.left(selected.c.observation["error"].astext, 4096).label("error"),
        func.left(ProtocolRun.attempt_result["metric_evaluation"]["error"].astext, 4096).label("evaluation_error"),
        func.left(ProtocolRun.error, 4096).label("execution_error"),
    ).select_from(page).outerjoin(ProtocolRun, ProtocolRun.id == page.c.run_id).outerjoin(
        selected, true(),
    ).order_by(page.c.cell_id, page.c.position)


def metric_observation_reason(row: Any) -> str | None:
    if row["status"] == "measured":
        return None
    if row["error"]:
        return row["error"]
    if row["status"]:
        return {
            "unavailable": "The producer reported this metric as unavailable without a reason.",
            "failed": "The metric producer failed without recording an error.",
            "timed_out": "The metric producer timed out.",
            "cancelled": "Metric evaluation was cancelled.",
            "not_applicable": "This metric does not apply to this execution.",
        }.get(row["status"], "No measurement was recorded.")
    if row["evaluation_state"] == "failed":
        return row["evaluation_error"] or "Metric evaluation failed without recording an error."
    if row["execution_status"] == "not_started":
        return "This execution has not started; no measurement has been recorded."
    if row["run_id"] is None:
        return "No attempt evidence is recorded for this execution; the selected metric has no recorded observation."
    if row["execution_status"] in {"pending", "queued", "running", "finalizing"}:
        return "This execution is still in progress; the measurement has not been recorded yet."
    if row["execution_status"] in {"failed", "cancelled", "limit_reached"}:
        return row["execution_error"] or {
            "failed": "This execution failed before recording the metric.",
            "cancelled": "This execution was cancelled before recording the metric.",
            "limit_reached": "This execution reached its iteration limit before recording the metric.",
        }[row["execution_status"]]
    if row["evaluation_state"] in {"pending", "queued", "running"}:
        return "Metric evaluation is still in progress."
    return "No observation was recorded for this selected metric in this attempt; the stored result provides no reason."


async def read_metric_observations(
    db: AsyncSession, scope: ResultScope, *, metric_key: str, cell_ids: list[uuid.UUID],
    offset: int = 0, limit: int = PAGE_SIZE,
) -> dict[str, Any]:
    definitions = {metric["key"]: identifier for identifier, metric in result_metrics(scope).items()}
    if metric_key not in definitions:
        raise ValueError("The selected metric is not declared in this experiment version.")
    if not cell_ids or len(cell_ids) > PAGE_SIZE or offset < 0:
        raise ValueError("Select between 1 and 20 cells and a nonnegative offset.")
    page_size(limit)
    rows = (await db.execute(metric_observations_query(
        scope, definitions[metric_key], cell_ids, offset=offset, limit=limit,
    ))).mappings().all()
    cells = {str(identifier): {"cell_id": str(identifier), "items": [], "total": 0} for identifier in cell_ids}
    for row in rows:
        cell = cells[str(row["cell_id"])]
        cell["total"] = row["total"]
        cell["items"].append({
            "slot_id": str(row["slot_id"]), "replicate_label": row["replicate_label"],
            "replicate_number": row["replicate_number"], "row_index": row["row_index"],
            "execution_status": row["execution_status"], "status": row["status"] or "not_recorded",
            "value_preview": row["value_preview"], "value_truncated": bool(row["value_truncated"]),
            "reason": metric_observation_reason(row),
            "exclusion_reason": (
                None if scope.unit == "row" else
                "Excluded from cell aggregation because this attempt reached its iteration limit."
                if row["truncated"] or row["execution_status"] == "limit_reached"
                else "Excluded from cell aggregation because this attempt did not complete."
                if row["execution_status"] != "completed" else None
            ),
        })
    return {"cells": list(cells.values()), "offset": offset, "limit": limit}


async def read_execution_neighbors(db: AsyncSession, scope: ResultScope, *, slot_id: uuid.UUID) -> dict[str, Any]:
    """Adjacent inspectable results within the selected cell, across list pages."""
    slots = slot_query(scope).subquery("slots")
    current = (await db.execute(select(slots.c.cell_id, slots.c.replicate_number, slots.c.row_index,
                                       slots.c.slot_id).where(slots.c.slot_id == slot_id))).mappings().one_or_none()
    if current is None:
        raise RunResultsProjectionError("slot_not_found")
    ordering = (
        slots.c.replicate_number, func.coalesce(cast(slots.c.row_index, BigInteger), -1), cast(slots.c.slot_id, Text),
    )
    position = (current["replicate_number"], current["row_index"] if current["row_index"] is not None else -1,
                str(current["slot_id"]))
    available = select(slots.c.slot_id).where(slots.c.cell_id == current["cell_id"],
                                            or_(slots.c.run_id.is_not(None), slots.c.status == "completed"))
    previous = await db.scalar(available.where(tuple_(*ordering) < position)
                               .order_by(*(column.desc() for column in ordering)).limit(1))
    following = await db.scalar(available.where(tuple_(*ordering) > position).order_by(*ordering).limit(1))
    return {"previous_slot_id": str(previous) if previous else None,
            "next_slot_id": str(following) if following else None}


async def read_attempts(
    db: AsyncSession,
    scope: ResultScope,
    *,
    slot_id: uuid.UUID,
    cursor: str | None = None,
    limit: int = PAGE_SIZE,
) -> dict[str, Any]:
    filters = {"slot_id": str(slot_id)}
    position = decode_cursor(cursor, scope, "attempts", filters)
    slots = slot_query(scope).subquery("slots")
    slot = (await db.execute(select(slots).where(slots.c.slot_id == slot_id))).mappings().one_or_none()
    if slot is None:
        raise RunResultsProjectionError("slot_not_found")
    run = ProtocolRun
    match = (
        run.row_result_id == slot_id
        if scope.unit == "row"
        else and_(
            run.row_result_id.is_(None),
            or_(
                run.replicate_result_id == slot_id,
                and_(
                    run.replicate_result_id.is_(None),
                    legacy_flag(scope),
                    run.replicate_label == slot["replicate_label"],
                    run.factor_values == slot["factor_values"],
                ),
            ),
        )
    )
    query = select(
        run.id,
        run.status,
        run.created_at,
        run.completed_at,
        func.left(run.error, MAX_RUN_ERROR_LENGTH).label("error"),
        run.result_summary,
        run.usage_summary,
    ).where(
        run.protocol_id == scope.protocol_id,
        run.protocol_revision_id == scope.protocol_revision_id,
        run.design_revision_id == scope.design_revision_id,
        run.is_test_run.is_(False),
        run.target_node_id.is_(None),
        match,
    )
    if position is not None:
        from datetime import datetime

        if len(position) != 2:
            raise ValueError("invalid_cursor")
        time, identifier = datetime.fromisoformat(position[0]), uuid.UUID(position[1])
        query = query.where(or_(run.created_at < time, and_(run.created_at == time, run.id < identifier)))
    rows = (
        (await db.execute(query.order_by(run.created_at.desc(), run.id.desc()).limit(page_size(limit) + 1)))
        .mappings()
        .all()
    )
    legacy = None
    if slot["run_id"] is None and slot["status"] == "completed" and scope.unit == "replicate":
        record = (
            (
                await db.execute(
                    select(FactorialReplicateResult.metric_values, FactorialReplicateResult.artifacts)
                    .join(FactorialCell)
                    .where(
                        FactorialReplicateResult.id == slot_id,
                        FactorialCell.experiment_id == scope.experiment_id,
                        FactorialCell.design_revision_id == scope.design_revision_id,
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        legacy = dict(record) if record else None
    page = {
        "slot": execution_payload(dict(slot)),
        "legacy_result": legacy,
        "items": [
            {
                "run_id": str(row["id"]),
                "status": row["status"],
                "created_at": row["created_at"],
                "completed_at": row["completed_at"],
                "error": row["error"],
                "current": row["id"] == slot["run_id"],
                "result": row["result_summary"],
                "usage": row["usage_summary"],
            }
            for row in rows[:limit]
        ],
        "next_cursor": encode_cursor(
            scope, "attempts", [rows[limit - 1]["created_at"].isoformat(), str(rows[limit - 1]["id"])], filters
        )
        if len(rows) > limit
        else None,
    }
    await enrich_run_errors(db, scope, [page["slot"], *page["items"]])
    return page


async def lookup_slot(db: AsyncSession, scope: ResultScope, replicate_label: str) -> dict[str, Any]:
    slots = slot_query(scope).subquery("slots")
    rows = (await db.execute(select(slots).where(slots.c.replicate_label == replicate_label).limit(2))).mappings().all()
    if not rows:
        raise RunResultsProjectionError("slot_not_found")
    if len(rows) != 1:
        raise ValueError("ambiguous_replicate_label_use_slot_id")
    payload = execution_payload(dict(rows[0]))
    await enrich_run_errors(db, scope, [payload])
    return payload


async def read_cell(
    db: AsyncSession, scope: ResultScope, cell_id: uuid.UUID | None, cell_label: str | None
) -> dict[str, Any]:
    numbers = cell_numbers_query(scope)
    query = (
        select(FactorialCell.id, FactorialCell.cell_label, FactorialCell.factor_values, ResultCellRollup.data,
               numbers.c.cell_number, numbers.c.previous_cell_id, numbers.c.next_cell_id)
        .join(numbers, numbers.c.cell_id == FactorialCell.id)
        .outerjoin(
            ResultCellRollup,
            and_(ResultCellRollup.cell_id == FactorialCell.id, ResultCellRollup.scope_key == scope.key),
        )
        .where(
            FactorialCell.experiment_id == scope.experiment_id,
            FactorialCell.design_revision_id == scope.design_revision_id,
            *cell_predicates(scope),
        )
    )
    query = query.where(FactorialCell.id == cell_id) if cell_id else query.where(FactorialCell.cell_label == cell_label)
    row = (await db.execute(query)).mappings().one_or_none()
    if row is None:
        raise RunResultsProjectionError("cell_not_found")
    return {
        "cell_id": str(row["id"]),
        "cell_label": row["cell_label"],
        "factor_values": row["factor_values"] or {},
        **(row["data"] or {}),
        "cell_number": row["cell_number"],
        "previous_cell_id": str(row["previous_cell_id"]) if row["previous_cell_id"] else None,
        "next_cell_id": str(row["next_cell_id"]) if row["next_cell_id"] else None,
    }


async def read_attempt_detail(db: AsyncSession, scope: ResultScope, run_id: uuid.UUID) -> dict[str, Any]:
    # This is the only interactive operation that selects evidence for a run.
    # Ownership and publication/design scope are checked before it can be returned.
    query = select(
        ProtocolRun.id,
        ProtocolRun.status,
        func.left(ProtocolRun.error, MAX_RUN_ERROR_LENGTH).label("error"),
        ProtocolRun.started_at,
        ProtocolRun.completed_at,
        ProtocolRun.protocol_revision_id,
        ProtocolRun.dataset_row,
        case((ProtocolRun.dataset_inputs.is_(None), "legacy.unknown"), else_="pinned").label(
            "dataset_input_provenance"
        ),
        ProtocolRun.usage_summary,
        func.asaree_attempt_preview(ProtocolRun.attempt_result).label("attempt_result"),
        func.asaree_node_preview(ProtocolRun.node_runs).label("node_runs"),
    ).where(
        ProtocolRun.id == run_id,
        ProtocolRun.protocol_id == scope.protocol_id,
        ProtocolRun.protocol_revision_id == scope.protocol_revision_id,
        or_(
            ProtocolRun.design_revision_id == scope.design_revision_id,
            and_(legacy_flag(scope), ProtocolRun.design_revision_id.is_(None)),
        ),
        ProtocolRun.is_test_run.is_(False),
        ProtocolRun.target_node_id.is_(None),
    )
    run = (await db.execute(query)).mappings().one_or_none()
    if run is None:
        raise RunResultsProjectionError("attempt_not_found")
    node_labels = _node_labels(scope.graph)
    detail = {
        **dict(run),
        "run_id": str(run["id"]),
        "node_labels": node_labels,
        "node_types": {
            node["id"]: node["type"]
            for node in (scope.graph or {}).get("nodes") or []
            if isinstance(node, dict) and isinstance(node.get("id"), str) and isinstance(node.get("type"), str)
        },
        "memories": await list_saved_memory(db, run_id, node_labels, graph=scope.graph or {}),
        "usage": run["usage_summary"],
        "protocol_revision_id": str(run["protocol_revision_id"]) if run["protocol_revision_id"] else None,
    }
    await enrich_run_errors(db, scope, [detail])
    return detail


def failed_node_errors_query(scope: ResultScope, run_ids: list[uuid.UUID]) -> Any:
    """Project only bounded failure text for the already-paged generic errors."""
    run = ProtocolRun
    nodes = func.jsonb_each(case(
        (func.jsonb_typeof(run.node_runs) == 'object', run.node_runs), else_=cast(literal('{}'), JSONB),
    )).table_valued('key', 'value').lateral('failed_nodes')
    state = cast(nodes.c.value, JSONB)
    failures = select(
        run.id.label('run_id'), nodes.c.key.label('node_id'),
        state['status'].astext.label('status'),
        func.left(state['error'].astext, MAX_NODE_ERROR_LENGTH + 1).label('error'),
        func.count().over(partition_by=run.id).label('total'),
        func.row_number().over(partition_by=run.id, order_by=nodes.c.key).label('position'),
    ).select_from(run).join(nodes, true()).where(
        run.id.in_(run_ids), run.protocol_id == scope.protocol_id,
        run.protocol_revision_id == scope.protocol_revision_id,
        or_(run.design_revision_id == scope.design_revision_id,
            and_(legacy_flag(scope), run.design_revision_id.is_(None))),
        run.is_test_run.is_(False), run.target_node_id.is_(None),
        state['status'].astext.in_(('failed', 'limit_reached')),
    ).subquery('failed_node_errors')
    return select(failures).where(failures.c.position <= MAX_FAILED_NODES).order_by(
        failures.c.run_id, failures.c.position,
    )


async def enrich_run_errors(db: AsyncSession, scope: ResultScope, items: list[dict[str, Any]]) -> None:
    """Recover historical generic errors without fetching node outputs or whole evidence."""
    pending = [item for item in items if item.get('run_id') and item.get('status') in {'failed', 'limit_reached'}
               and is_generic_run_error(item.get('error'))]
    if not pending:
        return
    run_ids = list({uuid.UUID(item['run_id']) for item in pending})
    rows = (await db.execute(failed_node_errors_query(scope, run_ids))).mappings().all()
    failures: dict[str, dict[str, Any]] = {}
    totals: dict[str, int] = {}
    for row in rows:
        identifier = str(row['run_id'])
        failures.setdefault(identifier, {})[row['node_id']] = {'status': row['status'], 'error': row['error']}
        totals[identifier] = row['total']
    for item in pending:
        identifier = item['run_id']
        item['error'] = summarize_node_failures(
            scope.graph, failures.get(identifier, {}), total_failures=totals.get(identifier),
        )


async def read_evidence(
    db: AsyncSession, scope: ResultScope, run_id: uuid.UUID, *, document: str, offset: int = 0, limit: int = 16384
) -> dict[str, Any]:
    if (
        document not in {"attempt_result", "node_runs", "conversation", "dataset_row", "dataset_inputs"}
        or offset < 0
        or not 1 <= limit <= 16384
    ):
        raise ValueError("invalid_evidence_selection")
    value = cast(getattr(ProtocolRun, document), Text)
    row = (
        (
            await db.execute(
                select(func.substr(value, offset + 1, limit).label("text"), func.length(value).label("length")).where(
                    ProtocolRun.id == run_id,
                    ProtocolRun.protocol_id == scope.protocol_id,
                    ProtocolRun.protocol_revision_id == scope.protocol_revision_id,
                    or_(
                        ProtocolRun.design_revision_id == scope.design_revision_id,
                        and_(legacy_flag(scope), ProtocolRun.design_revision_id.is_(None)),
                    ),
                    ProtocolRun.is_test_run.is_(False),
                    ProtocolRun.target_node_id.is_(None),
                )
            )
        )
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise RunResultsProjectionError("attempt_not_found")
    return {
        "text": row["text"] or "null",
        "next_offset": offset + limit if (row["length"] or 0) > offset + limit else None,
    }


async def read_conversation(
    db: AsyncSession,
    scope: ResultScope,
    run_id: uuid.UUID,
    *,
    offset: int = 0,
    limit: int = PAGE_SIZE,
) -> dict[str, Any]:
    if offset < 0:
        raise ValueError("invalid_offset")
    page_size(limit)
    # Slice JSON in PostgreSQL. A long transcript never enters API memory whole.
    messages = ProtocolRun.conversation["messages"]
    elements = (
        func.jsonb_array_elements(
            case((func.jsonb_typeof(messages) == "array", messages), else_=cast(literal("[]"), JSONB))
        )
        .table_valued("value", with_ordinality="ordinal")
        .render_derived()
    )
    items = (
        select(elements.c.value)
        .where(elements.c.ordinal > offset)
        .order_by(elements.c.ordinal)
        .limit(limit + 1)
        .lateral()
    )
    query = (
        select(
            case(
                (
                    func.length(cast(items.c.value, Text)) > 4096,
                    func.jsonb_build_object("preview", func.left(cast(items.c.value, Text), 4096), "truncated", True),
                ),
                else_=cast(items.c.value, JSONB),
            )
        )
        .select_from(ProtocolRun)
        .join(items, true())
        .where(
            ProtocolRun.id == run_id,
            ProtocolRun.protocol_id == scope.protocol_id,
            ProtocolRun.protocol_revision_id == scope.protocol_revision_id,
            ProtocolRun.design_revision_id == scope.design_revision_id,
            ProtocolRun.is_test_run.is_(False),
            ProtocolRun.target_node_id.is_(None),
        )
    )
    rows = list((await db.execute(query)).scalars().all())
    return {"items": rows[:limit], "next_offset": offset + limit if len(rows) > limit else None}
