"""Coalesced SQL rollups over compact slots, driven by the transactional outbox."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import Float, Text, and_, case, cast, delete, distinct, false, func, literal, or_, select, true, update
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, insert
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.database import get_session
from asaree.models.factorial_cell import FactorialCell
from asaree.models.factorial_replicate_result import FactorialReplicateResult
from asaree.models.protocol import Protocol
from asaree.models.protocol_run import ProtocolRun
from asaree.models.result_read_model import ResultCellMetric, ResultCellRollup, ResultRefresh
from asaree.services.experiment_run_results import RunResultsProjectionError
from asaree.services.indexed_row_source import read_indexed_row_source
from asaree.services.metrics import normalize_metrics
from asaree.services.result_reads import (
    ResultScope,
    cell_predicates,
    parent_predicates,
    resolve_result_scope,
    result_metrics,
    runtime_metrics,
    slot_query,
)

logger = logging.getLogger(__name__)
STATUSES = ("not_started", "pending", "running", "finalizing", "completed", "failed", "cancelled", "limit_reached")
RESULT_ISSUES = (
    "failed", "cancelled", "limit_reached", "measurement_failed", "no_measurements", "measurements_missing",
)


def rollup_query(scope: ResultScope) -> Any:
    slots = slot_query(scope).cte("slots")
    parent_query = select(
        FactorialCell.id.label("cell_id"), func.count(FactorialReplicateResult.id).label("replicate_count")
    )
    parents = (
        parent_query.outerjoin(
            FactorialReplicateResult,
            and_(FactorialReplicateResult.cell_id == FactorialCell.id, *parent_predicates(scope)),
        )
        .where(
            FactorialCell.experiment_id == scope.experiment_id,
            FactorialCell.design_revision_id == scope.design_revision_id,
            *cell_predicates(scope),
        )
        .group_by(FactorialCell.id)
        .cte("parents")
    )
    stats_columns = [slots.c.cell_id, func.count().label("total")]
    observations = (
        func.jsonb_array_elements(func.coalesce(slots.c.result["observations"], cast(literal("[]"), JSONB)))
        .table_valued("value")
        .lateral("observations")
    )
    measured = (
        select(literal(1))
        .select_from(observations)
        .where(cast(observations.c.value, JSONB)["status"].astext == "measured")
        .correlate(slots)
        .exists()
    )
    stats_columns.append(
        func.count().filter(and_(slots.c.status == "completed", (slots.c.run_id.is_(None) | measured))).label("scored")
    )
    declarations = (
        scope.measurement_plan.get("metrics", []) if scope.measurement_plan is not None
        else normalize_metrics((scope.design_spec or {}).get("metrics"))
    )
    expected_ids = {metric["id"] for metric in declarations if metric.get("id")}
    observation_id = cast(observations.c.value, JSONB)["metric_id"].astext
    observation_status = cast(observations.c.value, JSONB)["status"].astext
    obtained = select(func.count(distinct(observation_id))).select_from(observations).where(
        observation_id.in_(expected_ids), observation_status.in_(("measured", "not_applicable"))
    ).correlate(slots).scalar_subquery()
    has_measurement = select(literal(1)).select_from(observations).where(
        observation_id.in_(expected_ids), observation_status == "measured"
    ).correlate(slots).exists()
    evaluation = func.coalesce(slots.c.result["evaluation_state"].astext, "")
    scoring_pending = evaluation.in_(("pending", "queued", "running"))
    usable = and_(slots.c.status == "completed", ~scoring_pending, evaluation != "failed",
                  func.coalesce(slots.c.result["truncated"].as_boolean(), false()).is_(False),
                  obtained == len(expected_ids), has_measurement)
    needs_attention = or_(slots.c.status.in_(("failed", "cancelled", "limit_reached")),
                          and_(slots.c.status == "completed", ~scoring_pending, ~usable))
    issue = case(
        (slots.c.status == "failed", "failed"),
        (slots.c.status == "cancelled", "cancelled"),
        (or_(slots.c.status == "limit_reached", slots.c.result["truncated"].as_boolean().is_(True)), "limit_reached"),
        (evaluation == "failed", "measurement_failed"),
        (false() if expected_ids else true(), "no_measurements"),
        else_="measurements_missing",
    )
    stats_columns += [
        func.count().filter(usable).label("usable_results"),
        func.count().filter(needs_attention).label("results_needing_attention"),
        *[func.count().filter(and_(needs_attention, issue == reason)).label(f"issue_{reason}")
          for reason in RESULT_ISSUES],
    ]
    stats_columns += [func.count().filter(slots.c.status == status).label(status) for status in STATUSES]
    stats_columns += [
        func.count().filter(slots.c.run_id.is_not(None)).label("executed"),
        func.count().filter(slots.c.result["truncated"].as_boolean().is_(True)).label("truncated"),
        func.count().filter(slots.c.result["evaluation_state"].as_string() == "running").label("evaluating"),
        func.count().filter(slots.c.usage["complete"].as_boolean().is_(True)).label("usage_complete"),
        func.count()
        .filter(
            and_(
                slots.c.run_id.is_not(None),
                slots.c.status.in_(("completed", "failed", "cancelled", "limit_reached")),
                slots.c.usage["settled"].as_boolean().is_not(True),
            )
        )
        .label("usage_pending"),
    ]
    for key in ("cost_usd", "input_tokens", "output_tokens", "total_tokens", "duration_seconds", "agent_run_count"):
        stats_columns.append(func.sum(slots.c.usage[key].as_float()).label(key))
    stats = select(*stats_columns).group_by(slots.c.cell_id).cte("stats")
    metrics = func.jsonb_each(slots.c.result["metrics"]).table_valued("key", "value").lateral("metrics")
    identities = {
        identifier: metric["key"]
        for identifier, metric in result_metrics(scope).items()
        if metric["aggregation"] in {"mean", "sum"} and metric["valueType"] in {"number", "boolean"}
    }
    metric_key = case(identities, value=metrics.c.key, else_=None) if identities else metrics.c.key
    metric_query = select(
        slots.c.cell_id,
        metric_key.label("key"),
        func.avg(cast(metrics.c.value, Float)).label("mean"),
        func.sum(cast(metrics.c.value, Float)).label("sum"),
        func.count().label("count"),
    )
    values = (
        metric_query.select_from(slots)
        .join(metrics, true())
        .where(
            metric_key.is_not(None) if identities else false(),
            slots.c.status == "completed",
            slots.c.result["truncated"].as_boolean().is_(False),
        )
        .group_by(slots.c.cell_id, metric_key)
        .cte("metric_values")
    )
    metric_stats = (
        select(
            values.c.cell_id,
            func.jsonb_object_agg(
                values.c.key,
                func.jsonb_build_object("mean", values.c.mean, "sum", values.c.sum, "count", values.c.count),
            ).label("metrics"),
        )
        .group_by(values.c.cell_id)
        .cte("metric_stats")
    )
    usage_keys = ("cost_usd", "input_tokens", "output_tokens", "total_tokens", "duration_seconds", "agent_run_count")
    all_usage = (
        select(
            func.jsonb_build_object(
                *[part for key in usage_keys for part in (key, func.sum(ProtocolRun.usage_summary[key].as_float()))]
            ).label("all_attempt_usage")
        )
        .where(
            ProtocolRun.protocol_id == scope.protocol_id,
            ProtocolRun.protocol_revision_id == scope.protocol_revision_id,
            ProtocolRun.design_revision_id == scope.design_revision_id,
            ProtocolRun.is_test_run.is_(False),
            ProtocolRun.target_node_id.is_(None),
        )
        .cte("all_usage")
    )
    return (
        select(
            all_usage.c.all_attempt_usage,
            parents,
            *[column for column in stats.c if column.key != "cell_id"],
            metric_stats.c.metrics,
        )
        .select_from(
            all_usage.outerjoin(parents, true())
            .outerjoin(stats, stats.c.cell_id == parents.c.cell_id)
            .outerjoin(metric_stats, metric_stats.c.cell_id == parents.c.cell_id)
        )
        .order_by(parents.c.cell_id)
    )


async def rebuild_result_summary(db: AsyncSession, scope: ResultScope, generation: int) -> None:
    """One SQL snapshot supplies both cell and overall counts, published atomically.

    Rebuilding from current contributions makes repeated deliveries and reruns
    idempotent. No decrement/increment arithmetic can drift after a worker crash.
    Cell rows are streamed and upserted in batches to bound worker memory.
    """
    existing = await db.get(ResultRefresh, scope.key)
    cached = existing.summary if existing is not None else None
    totals: dict[str, int] = {status: 0 for status in STATUSES}
    totals.update(
        total=0,
        cells=0,
        replicates=0,
        truncated=0,
        evaluating=0,
        usage_complete=0,
        usage_pending=0,
        executed=0,
        scored=0,
    )
    usage: dict[str, float | None] = {
        key: None
        for key in ("cost_usd", "input_tokens", "output_tokens", "total_tokens", "duration_seconds", "agent_run_count")
    }
    aggregations = {metric["key"]: metric["aggregation"] for metric in result_metrics(scope).values()}
    metric_totals: dict[str, float | None] = {
        metric["key"]: None for metric in runtime_metrics(scope).values()
        if metric["aggregation"] == "sum" and metric["valueType"] in {"number", "boolean"}
    }
    metric_total_counts = {key: 0 for key in metric_totals}
    batch = []
    result = await db.stream(rollup_query(scope))
    all_usage_totals: dict[str, Any] = {}
    async for row in result.mappings():
        all_usage_totals = row["all_attempt_usage"]
        if row["cell_id"] is None:
            continue
        counts = {status: int(row[status] or 0) for status in STATUSES}
        metrics = row["metrics"] or {}
        for key, value in metrics.items():
            if key in metric_totals and value["count"] > 0 and value["sum"] is not None:
                metric_totals[key] = (metric_totals[key] or 0) + float(value["sum"])
                metric_total_counts[key] += int(value["count"])
        data = {
            "replicate_count": int(row["replicate_count"]),
            "total": int(row["total"] or 0),
            "counts": counts,
            "truncated": int(row["truncated"] or 0),
            "usable_results": int(row["usable_results"] or 0),
            "results_needing_attention": int(row["results_needing_attention"] or 0),
            "result_issues": {reason: int(row[f"issue_{reason}"] or 0) for reason in RESULT_ISSUES},
            "usage": {key: row[key] for key in usage},
            "metric_values": {
                key: value["sum" if aggregations.get(key) == "sum" else "mean"] for key, value in metrics.items()
            }
            if scope.unit == "replicate"
            else {},
            "metric_counts": {key: value["count"] for key, value in metrics.items()}
            if scope.unit == "replicate"
            else {},
        }
        totals["cells"] += 1
        totals["replicates"] += int(row["replicate_count"])
        for key in (
            "total",
            "truncated",
            "evaluating",
            "usage_complete",
            "usage_pending",
            "executed",
            "scored",
            *STATUSES,
        ):
            totals[key] += int(row[key] or 0)
        for key in usage:
            if row[key] is not None:
                usage[key] = (usage[key] or 0) + float(row[key])
        batch.append({"scope_key": scope.key, "cell_id": row["cell_id"], "generation": generation, "data": data})
        if len(batch) == 100:
            await _write_cells(db, batch)
            batch = []
    if batch:
        await _write_cells(db, batch)
    await db.execute(
        delete(ResultCellRollup).where(
            ResultCellRollup.scope_key == scope.key,
            ResultCellRollup.generation != generation,
        )
    )
    await db.execute(
        delete(ResultCellMetric).where(
            ResultCellMetric.scope_key == scope.key,
            ResultCellMetric.generation != generation,
        )
    )
    row_count = cached.get("source_row_count") if cached else None
    if scope.row_plan is not None and row_count is None:
        dataset_id = scope.row_plan.get("driver_dataset_id")
        import uuid

        from asaree.models.dataset import RegisteredDataset

        dataset = await db.get(RegisteredDataset, uuid.UUID(dataset_id)) if dataset_id else None
        if dataset is not None:
            from asaree.services.dataset_row_csv import DatasetRowCsvError

            try:
                protocol = await db.get(Protocol, scope.protocol_id)
                if protocol is None:
                    raise DatasetRowCsvError("source_unavailable", "owning protocol is unavailable")
                indexed = await read_indexed_row_source(
                    db, dataset_id=dataset.id, owner_id=protocol.owner_id,
                )
                row_count = len(indexed.rows)
            except DatasetRowCsvError:
                row_count = None
    physical_total = totals["total"]
    if scope.unit == "row" and row_count is not None:
        expected = row_count * totals["replicates"]
        totals["not_started"] += max(0, expected - physical_total)
        totals["total"] = max(expected, physical_total)
        # Cell cards use the same forecast as the overview, rather than showing
        # only slots already materialized by the planner.
        await db.execute(
            update(ResultCellRollup)
            .where(ResultCellRollup.scope_key == scope.key)
            .values(
                data=func.jsonb_set(
                    func.jsonb_set(
                        ResultCellRollup.data,
                        cast(literal("{total}"), ARRAY(Text)),
                        func.to_jsonb(ResultCellRollup.data["replicate_count"].as_integer() * row_count),
                    ),
                    cast(literal("{counts,not_started}"), ARRAY(Text)),
                    func.to_jsonb(
                        func.greatest(
                            0,
                            ResultCellRollup.data["replicate_count"].as_integer() * row_count
                            - ResultCellRollup.data["total"].as_integer(),
                        )
                        + ResultCellRollup.data["counts"]["not_started"].as_integer()
                    ),
                )
            )
        )
    cells = ResultCellRollup
    result_status = case(
        (cells.data["results_needing_attention"].as_integer() > 0, "needs_attention"),
        (and_(cells.data["total"].as_integer() > 0,
              cells.data["usable_results"].as_integer() == cells.data["total"].as_integer(),
              literal(scope.unit != "row" or row_count is not None)), "ready"),
        else_="awaiting_results",
    )
    await db.execute(update(cells).where(cells.scope_key == scope.key).values(
        data=func.jsonb_set(cells.data, cast(literal("{result_status}"), ARRAY(Text)),
                            func.to_jsonb(cast(result_status, Text)))
    ))
    result_counts = (await db.execute(select(*[
        func.count().filter(result_status == status).label(status)
        for status in ("ready", "needs_attention", "awaiting_results")
    ]).where(cells.scope_key == scope.key))).mappings().one()
    summary = {
        "counts": {status: totals[status] for status in STATUSES},
        "total": totals["total"],
        "planned_count": physical_total,
        "executed_count": totals["executed"],
        "scored_count": totals["scored"],
        "cell_result_counts": {key: int(value) for key, value in result_counts.items()},
        "cell_result_details_version": 2,
        "cell_count": totals["cells"],
        "replicate_count": totals["replicates"],
        "usage": usage,
        "metric_totals": metric_totals,
        "metric_total_counts": metric_total_counts,
        "usage_complete_count": totals["usage_complete"],
        "truncated_count": totals["truncated"],
        "evaluating_count": totals["evaluating"],
        "source_row_count": row_count,
        "expected": row_count * totals["replicates"]
        if row_count is not None
        else None
        if scope.unit == "row"
        else totals["total"],
        "has_active": any(totals[key] for key in ("pending", "running", "finalizing", "evaluating", "usage_pending")),
        "usage_pending_count": totals["usage_pending"],
        "as_of": datetime.now(UTC).isoformat(),
    }
    summary["all_attempt_usage"] = all_usage_totals
    # generation may have advanced during this rebuild. Preserve the new dirty
    # generation; the next delivery rebuilds it. Cell/overview publication is one transaction.
    await db.execute(
        update(ResultRefresh)
        .where(ResultRefresh.scope_key == scope.key)
        .values(
            summary=summary,
            processed_generation=generation,
            error=None,
        )
    )


async def _write_cells(db: AsyncSession, rows: list[dict[str, Any]]) -> None:
    statement = insert(ResultCellRollup).values(rows)
    await db.execute(
        statement.on_conflict_do_update(
            index_elements=[ResultCellRollup.scope_key, ResultCellRollup.cell_id],
            set_={"generation": statement.excluded.generation, "data": statement.excluded.data},
        )
    )
    metric_rows = [
        {
            "scope_key": row["scope_key"],
            "cell_id": row["cell_id"],
            "generation": row["generation"],
            "metric_key": key,
            "value": value,
        }
        for row in rows
        for key, value in row["data"]["metric_values"].items()
    ]
    if metric_rows:
        statement = insert(ResultCellMetric).values(metric_rows)
        await db.execute(
            statement.on_conflict_do_update(
                index_elements=[ResultCellMetric.scope_key, ResultCellMetric.metric_key, ResultCellMetric.cell_id],
                set_={"value": statement.excluded.value, "generation": statement.excluded.generation},
            )
        )


async def refresh_result_summaries(_ctx: dict[str, Any]) -> None:
    """Durable work survives Redis loss; the existing worker sweeps the SQL outbox."""
    async with get_session() as db:
        keys = list(
            (
                await db.execute(
                    select(ResultRefresh.scope_key)
                    .where(
                        ResultRefresh.generation != ResultRefresh.processed_generation,
                    )
                    .order_by(ResultRefresh.updated_at)
                    .limit(8)
                )
            ).scalars()
        )
    for key in keys:
        try:
            async with get_session() as db:
                # At most one projector publishes this scope, without holding an
                # outbox row lock while execution workers deliver new changes.
                locked = await db.scalar(select(func.pg_try_advisory_xact_lock(func.hashtextextended(key, 0))))
                if not locked:
                    continue
                refresh = await db.get(ResultRefresh, key)
                if refresh is None or refresh.generation == refresh.processed_generation:
                    continue
                experiment_id = await db.scalar(
                    select(Protocol.experiment_id).where(Protocol.id == refresh.protocol_id)
                )
                if experiment_id is None:
                    continue
                try:
                    scope = await resolve_result_scope(
                        db,
                        experiment_id=experiment_id,
                        protocol_id=refresh.protocol_id,
                        protocol_revision_id=refresh.protocol_revision_id,
                        design_revision_id=refresh.design_revision_id,
                        use_current_publication=False,
                    )
                except RunResultsProjectionError as exc:
                    if str(exc) != 'design_does_not_belong_to_experiment_version':
                        raise
                    # An old trigger could queue a draft design for a publication
                    # with no design. Discard only this derived, invalid generation;
                    # never relax the reader's publication boundary or delete runs.
                    await db.execute(delete(ResultRefresh).where(
                        ResultRefresh.scope_key == key, ResultRefresh.generation == refresh.generation))
                    logger.warning('result_summary_obsolete_scope_discarded', extra={'scope_key': key})
                    continue
                if scope.key != key:
                    await db.execute(
                        update(ResultRefresh)
                        .where(ResultRefresh.scope_key == key)
                        .values(
                            processed_generation=refresh.generation,
                        )
                    )
                    continue
                await rebuild_result_summary(db, scope, refresh.generation)
        except Exception:
            logger.exception("result_summary_refresh_failed", extra={"scope_key": key})
            async with get_session() as failed_db:
                await failed_db.execute(
                    update(ResultRefresh)
                    .where(ResultRefresh.scope_key == key)
                    .values(error="Summary refresh failed; retrying in the background.", updated_at=func.now())
                )
