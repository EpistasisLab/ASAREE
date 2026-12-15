"""Owned, version-scoped asynchronous commands and native export downloads."""

import uuid
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import select, text

from asaree.api.result_reads import Scope
from asaree.deps import CurrentUser, DbSession
from asaree.models.protocol import Protocol
from asaree.models.protocol_revision import ProtocolRevision
from asaree.models.result_job import ResultJob
from asaree.services import result_exports, result_jobs
from asaree.services.execution_releases import (
    ExecutionReleaseClosedError,
    accept_submission,
    accepting_release,
    release_is_closed,
)
from asaree.services.experiments import get_experiment

router = APIRouter(prefix="/experiments/{experiment_id}/execution-results/jobs", tags=["execution-results"])


class Command(BaseModel):
    kind: str = Field(pattern="^(plan|cancel|export)$")
    request_key: str = Field(min_length=1, max_length=100)
    cell_id: uuid.UUID | None = None
    replicate_ids: list[uuid.UUID] | None = Field(default=None, max_length=100)
    row_indices: list[int] | None = Field(default=None, max_length=100)
    rerun_slot_ids: list[uuid.UUID] = Field(default_factory=list, max_length=100)
    rerun_completed: bool = False
    format: str = Field(default="analysis_csv", pattern="^(analysis_csv|experiment_package)$")
    include_results: Literal[False] = False


def payload(job: ResultJob) -> dict[str, Any]:
    result = {
        "id": str(job.id),
        "kind": job.kind,
        "status": job.status,
        "progress": {
            key: value
            for key, value in job.progress.items()
            if key
            in {"scanned", "planned", "created", "skipped", "cancelled", "bytes", "cell_count", "replicate_count",
                "sha256"}
        },
        "error": job.error,
        "protocol_revision_id": str(job.protocol_revision_id) if job.protocol_revision_id else None,
        "format": job.params.get("selection", {}).get("format", "analysis_csv"),
    }
    if job.kind == "export" and job.status == "completed":
        token = result_exports.download_token(job)
        base = f"/api/experiments/{job.experiment_id}/execution-results/jobs/{job.id}/download"
        result["download_url"] = f"{base}?token={token}"
        result["schema_url"] = f"{base}?token={token}&metadata=true"
    return result


async def owned_job(db: DbSession, experiment_id: uuid.UUID, identifier: uuid.UUID, owner_id: uuid.UUID) -> ResultJob:
    await db.execute(text("SET LOCAL statement_timeout = '5s'"))
    job = await db.scalar(
        select(ResultJob).where(
            ResultJob.id == identifier, ResultJob.experiment_id == experiment_id, ResultJob.owner_id == owner_id
        )
    )
    if job is None:
        raise HTTPException(status_code=404, detail="job_not_found")
    return job


async def _committed(db: DbSession, job: ResultJob) -> dict[str, Any]:
    """Commit before answering, not after.

    get_db commits when FastAPI tears the dependency down, which happens after
    the response is sent. A client that creates a job and polls it straight
    away (the Runs tab, every SDK script) could then get job_not_found, or see
    a confirmation/cancellation that hadn't landed yet.
    """
    await db.commit()
    return payload(job)


@router.post("", status_code=202)
async def create(
    command: Command, user: CurrentUser, db: DbSession, scope: Scope,
    protocol_revision_id: uuid.UUID | None = None,
) -> dict[str, Any]:
    package = command.format == "experiment_package"
    if package and (
        command.kind != "export" or protocol_revision_id is None
        or command.cell_id or command.replicate_ids is not None or command.row_indices is not None
        or command.rerun_slot_ids or command.rerun_completed
    ):
        raise HTTPException(status_code=422, detail="Select one published experiment version for a complete package.")
    if package:
        publication = await db.scalar(select(ProtocolRevision).where(
            ProtocolRevision.id == protocol_revision_id, ProtocolRevision.protocol_id == scope.protocol_id,
        ))
        if publication is None:
            raise HTTPException(status_code=404, detail="protocol_revision_not_found")
        scope = replace(scope, design_revision_id=publication.design_revision_id, graph=publication.graph,
                        design_spec=(publication.experiment_snapshot or {}).get("design_spec"), versioned=True)
    if command.include_results and not package:
        raise HTTPException(status_code=422, detail="include_results requires an experiment package.")
    if command.kind == "plan":
        publication = (
            await db.get(ProtocolRevision, scope.protocol_revision_id) if scope.protocol_revision_id else None
        )
        try:
            await accept_submission(db, publication.execution_release if publication else None)
        except ExecutionReleaseClosedError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
    if command.row_indices is not None and (
        scope.unit != "row"
        or command.replicate_ids is None
        or len(command.replicate_ids) != 1
        or any(index < 0 for index in command.row_indices)
    ):
        raise HTTPException(status_code=422, detail="Row selection requires one replicate and nonnegative indices.")
    try:
        job = await result_jobs.create_job(
            db,
            scope,
            user.id,
            kind=command.kind,
            request_key=command.request_key,
            params=command.model_dump(
                mode="json", exclude={"kind", "request_key"} | (set() if package else {"format", "include_results"}),
                exclude_none=True,
            ),
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return await _committed(db, job)


@router.get("/{job_id}")
async def get(experiment_id: uuid.UUID, job_id: uuid.UUID, user: CurrentUser, db: DbSession) -> dict[str, Any]:
    return payload(await owned_job(db, experiment_id, job_id, user.id))


@router.post("/{job_id}/confirm", status_code=202)
async def confirm(experiment_id: uuid.UUID, job_id: uuid.UUID, user: CurrentUser, db: DbSession) -> dict[str, Any]:
    await db.execute(text("SET LOCAL statement_timeout = '5s'"))
    owned = await owned_job(db, experiment_id, job_id, user.id)
    release_error = None
    try:
        await accepting_release(db)
    except ExecutionReleaseClosedError as exc:
        release_error = exc
    current_revision_id = await db.scalar(
        select(Protocol.published_revision_id).where(Protocol.id == owned.protocol_id).with_for_update(key_share=True)
    )
    await db.execute(
        select(ResultJob.id)
        .where(ResultJob.id == job_id, ResultJob.owner_id == user.id, ResultJob.experiment_id == experiment_id)
        .with_for_update()
    )
    job = await db.get(ResultJob, job_id, populate_existing=True)
    if job is None:
        raise HTTPException(status_code=404, detail="Result job not found.")
    if job.kind != "plan" or job.status not in ("awaiting_confirmation", "queued", "completed"):
        raise HTTPException(status_code=409, detail="Batch preview is not ready for confirmation.")
    if job.status == "awaiting_confirmation":
        if release_error is not None:
            raise HTTPException(status_code=409, detail=str(release_error)) from release_error
        publication = await db.get(ProtocolRevision, job.protocol_revision_id) if job.protocol_revision_id else None
        if release_is_closed(publication.execution_release if publication else None):
            raise HTTPException(
                status_code=409,
                detail="This experiment version's execution release is closed. Publish a new version to submit work.",
            )
        if current_revision_id != job.protocol_revision_id:
            raise HTTPException(status_code=409, detail="Publication changed. Prepare a new batch.")
        job.status = "queued"
    return await _committed(db, job)


@router.post("/{job_id}/cancel")
async def cancel(
    experiment_id: uuid.UUID, job_id: uuid.UUID, user: CurrentUser, db: DbSession, preview_only: bool = False
) -> dict[str, Any]:
    await db.execute(text("SET LOCAL statement_timeout = '5s'"))
    await db.execute(
        select(ResultJob.id)
        .where(ResultJob.id == job_id, ResultJob.owner_id == user.id, ResultJob.experiment_id == experiment_id)
        .with_for_update()
    )
    job = await owned_job(db, experiment_id, job_id, user.id)
    if preview_only and job.status not in ("pending", "awaiting_confirmation"):
        return payload(job)
    if job.status not in ("completed", "expired"):
        job.status = "cancelled"
    return await _committed(db, job)


@router.get("/{job_id}/download", response_class=FileResponse)
async def download(
    experiment_id: uuid.UUID, job_id: uuid.UUID, token: str, db: DbSession, metadata: bool = False
) -> FileResponse:
    try:
        owner = result_exports.validate_download_token(token, job_id)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail="Download link expired or invalid.") from exc
    job = await owned_job(db, experiment_id, job_id, owner)
    package = job.params.get("selection", {}).get("format") == "experiment_package"
    path = result_exports.export_path(job_id, metadata=metadata, package=package)
    if (
        job.kind != "export"
        or job.status != "completed"
        or datetime.now(UTC) - job.created_at > result_exports.RETENTION
        or not path.is_file()
    ):
        raise HTTPException(status_code=410, detail="Export expired or unavailable; request a new export.")
    if package:
        experiment = await get_experiment(db, job.experiment_id)
        if experiment is None or experiment.owner_id != owner:
            raise HTTPException(status_code=404, detail="Experiment not found")
        version = await db.scalar(select(ProtocolRevision.revision).join(
            Protocol, ProtocolRevision.protocol_id == Protocol.id,
        ).where(
            ProtocolRevision.id == job.protocol_revision_id, Protocol.id == job.protocol_id,
            Protocol.experiment_id == experiment_id, Protocol.owner_id == owner,
        ))
        if version is None:
            raise HTTPException(status_code=404, detail="Published experiment version not found")
        filename = result_exports.package_filename(experiment.name, version=version, metadata=metadata)
    else:
        filename = f"results-{job_id}.{'schema.json' if metadata else 'csv'}"
    return FileResponse(
        path,
        media_type="application/json" if metadata else "application/zip" if package else "text/csv",
        filename=filename,
        headers={"Cache-Control": "private, no-store"},
    )
