"""Owned upload/preflight/confirmation and immutable source evidence readers."""
from __future__ import annotations

import asyncio
import hashlib
import itertools
import uuid
import zipfile
from contextlib import AsyncExitStack
from datetime import UTC, datetime, timedelta
from pathlib import PurePosixPath
from typing import Any, Literal
from urllib.parse import quote

import jwt
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from motoro.models.database import system_session
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert

from asaree.config import get_settings
from asaree.deps import CurrentUser, DbSession
from asaree.models.package_import import ImportedIdentity, PackageImport
from asaree.services import (
    okf_bundles,
    okf_documents,
    package_conflicts,
    package_persona_comparison,
    package_resource_comparison,
    package_source,
    personas,
)
from asaree.services import package_imports as imports
from asaree.services.experiment_packages import authorize_knowledge_export
from asaree.services.package_validation import member_path

router = APIRouter(prefix='/experiment-package-imports', tags=['experiment-packages'])


class Create(BaseModel):
    request_key: str = Field(min_length=1, max_length=100)


class ResourceChoice(BaseModel):
    kind: Literal['dataset', 'skill', 'persona', 'knowledge', 'mcp']
    source_id: str = Field(min_length=1, max_length=255)
    action: Literal['reuse', 'rename']
    destination_id: uuid.UUID | None = None
    fingerprint: str | None = None
    name: str | None = Field(default=None, max_length=255)


class ResourceChoices(BaseModel):
    choices: list[ResourceChoice] = Field(min_length=1, max_length=100000)


async def proposed_name_errors(db: DbSession, job: PackageImport, command: ResourceChoices) -> dict[str, str]:
    pending = {item['key']: item for item in job.preflight.get('conflicts', [])}
    requested = set()
    for choice in command.choices:
        key = f'{choice.kind}:{choice.source_id}'
        if key not in pending or key in requested:
            raise HTTPException(422, 'Choose each pending resource once.')
        requested.add(key)
    if not any(choice.action == 'rename' for choice in command.choices):
        return {}
    choices = await package_conflicts.load_choices(db, job)
    choices.update({f'{choice.kind}:{choice.source_id}': {'action': choice.action, 'name': (choice.name or '').strip()}
                    for choice in command.choices})
    sources = {}
    for record in job.preflight.get('resource_names', []):
        resource = package_conflicts.Resource(record['kind'], record['source_id'], record['name'],
                                              {'knowledge_kind': record.get('knowledge_kind')})
        sources[resource.key] = resource
    for key, record in pending.items():
        sources.setdefault(key, package_conflicts.Resource(record['kind'], record['source_id'], record['name'],
                                                           record.get('resource') or {}))
    async with AsyncExitStack() as stack:
        resources = db
        if any(choice.action == 'rename' and choice.kind in {'skill', 'knowledge', 'mcp'}
               for choice in command.choices):
            resources = await stack.enter_async_context(system_session(reason='validate owned import resource names'))
        return await package_conflicts.rename_errors(db, resources, job, list(sources.values()), choices, requested)


def payload(job: PackageImport) -> dict[str, Any]:
    result = {key: getattr(job, key) for key in (
        'id', 'status', 'sha256', 'preflight', 'progress', 'error', 'experiment_id',
        'expires_at', 'configured_at', 'created_at')}
    if job.preflight and job.status == 'completed':
        token = jwt.encode({'type': 'package_import_source', 'job': str(job.id), 'sub': str(job.owner_id),
                            'exp': datetime.now(UTC) + timedelta(minutes=5)},
                           get_settings().auth_secret_key, algorithm='HS256')
        result['source_url'] = f'/api/experiment-package-imports/{job.id}/download?token={token}'
    return result


async def owned(db: DbSession, identifier: uuid.UUID, owner: uuid.UUID, *, lock: bool = False) -> PackageImport:
    query = select(PackageImport).where(PackageImport.id == identifier, PackageImport.owner_id == owner)
    if lock:
        # Import mappings hold FK key-share locks while staging. State changes
        # never alter the request key, so NO KEY UPDATE permits cancellation
        # without waiting for the entire staging transaction to finish.
        query = query.with_for_update(key_share=True)
    job = await db.scalar(query.execution_options(populate_existing=True))
    if job is None:
        raise HTTPException(404, 'Import not found')
    return job


@router.post('', status_code=201)
async def create(command: Create, db: DbSession, user: CurrentUser) -> dict[str, Any]:
    identifier = uuid.uuid4()
    await db.execute(insert(PackageImport).values(id=identifier, owner_id=user.id, request_key=command.request_key,
        status='uploading', preflight={}, progress={}, generation=0,
        expires_at=datetime.now(UTC) + timedelta(hours=24)).on_conflict_do_nothing(
            constraint='uq_package_import_request'))
    job = await db.scalar(select(PackageImport).where(PackageImport.owner_id == user.id,
                                                     PackageImport.request_key == command.request_key))
    assert job is not None
    await db.commit()
    return payload(job)


@router.get('')
async def list_imports(
    db: DbSession, user: CurrentUser, experiment_id: uuid.UUID | None = None,
) -> list[dict[str, Any]]:
    query = select(PackageImport).where(PackageImport.owner_id == user.id)
    if experiment_id:
        query = query.where(PackageImport.experiment_id == experiment_id)
    return [payload(job) for job in (await db.scalars(query.order_by(PackageImport.created_at.desc()).limit(50))).all()]


@router.get('/{identifier}')
async def get(identifier: uuid.UUID, db: DbSession, user: CurrentUser) -> dict[str, Any]:
    return payload(await owned(db, identifier, user.id))


async def reviewed_candidate(identifier: uuid.UUID, kind: str, source_id: str, candidate_id: uuid.UUID,
                             fingerprint: str, db: DbSession, user: CurrentUser
                             ) -> tuple[PackageImport, dict[str, Any]]:
    job = await owned(db, identifier, user.id)
    if job.status != 'review_required' or job.expires_at <= datetime.now(UTC):
        raise HTTPException(409, 'This import is no longer awaiting resource review.')
    conflict = next((item for item in job.preflight.get('conflicts', [])
                     if item['kind'] == kind and item['source_id'] == source_id), None)
    candidate = next((item for item in (conflict or {}).get('candidates', [])
                      if item['id'] == str(candidate_id)), None)
    if candidate is None:
        raise HTTPException(404, 'Resource comparison not found in this import review.')
    assert conflict is not None
    if candidate['fingerprint'] != fingerprint:
        raise HTTPException(409, 'This resource review changed. Review the import again before choosing.')
    return job, conflict


@router.get('/{identifier}/resource-comparison')
async def compare_resource(identifier: uuid.UUID, kind: Literal['skill', 'knowledge', 'dataset', 'mcp'],
                           source_id: str, candidate_id: uuid.UUID, fingerprint: str, db: DbSession,
                           user: CurrentUser, path: str | None = None) -> JSONResponse:
    job, conflict = await reviewed_candidate(identifier, kind, source_id, candidate_id, fingerprint, db, user)
    data = conflict.get('resource')
    if not isinstance(data, dict):
        raise HTTPException(409, 'Start a new import to compare this resource.')
    resource = package_conflicts.Resource(kind, source_id, conflict['name'], data)
    try:
        async with AsyncExitStack() as stack:
            resources = db
            if kind in {'skill', 'knowledge', 'mcp'}:
                resources = await stack.enter_async_context(system_session(
                    reason='compare owned import resources without registration'))
            rows = await package_conflicts.candidates(db, resources, job, resource, resource.name,
                                                      identifier=candidate_id)
            if not rows:
                raise HTTPException(404, 'The existing resource is no longer available.')
            row = rows[0]
            if kind == 'knowledge':
                document = resource.data.get('knowledge_kind') == 'document'
                location = package_conflicts.knowledge_directory(resource.data.get('knowledge_kind'), row)
                managed = okf_documents.owner_root(user.id) if document else okf_bundles.owner_upload_root(user.id)
                await authorize_knowledge_export(resources, location, user.id,
                    external=not location.is_relative_to(managed.resolve()))
            signature = await asyncio.to_thread(package_conflicts.existing_signature, resource, row)
            if package_conflicts.resource_fingerprint(row, signature) != fingerprint:
                raise HTTPException(409, 'This resource changed since review. Review the import again before choosing.')
            result = await asyncio.to_thread(package_resource_comparison.build,
                job, resource, row, signature, imports.limits(), path)
    except (OSError, KeyError, TypeError, ValueError, zipfile.BadZipFile) as exc:
        raise HTTPException(409, 'Comparison unavailable. Review the resource and packaged files again.') from exc
    return JSONResponse(result, headers={'Cache-Control': 'private, no-store'})


@router.get('/{identifier}/persona-comparison')
async def compare_persona(identifier: uuid.UUID, source_id: str, candidate_id: uuid.UUID, fingerprint: str,
                          db: DbSession, user: CurrentUser) -> JSONResponse:
    job, conflict = await reviewed_candidate(identifier, 'persona', source_id, candidate_id, fingerprint, db, user)
    row = await personas.get_persona(db, candidate_id, owner_id=user.id)
    if row is None:
        raise HTTPException(404, 'The existing persona is no longer available.')
    resource = package_conflicts.Resource('persona', source_id, conflict['name'], {})
    existing = package_conflicts.existing_signature(resource, row)
    if package_conflicts.resource_fingerprint(row, existing) != fingerprint:
        raise HTTPException(409, 'This persona changed since review. Review the import again before choosing.')
    try:
        source = await asyncio.to_thread(package_source.document, job.id,
            f'resources/personas/{source_id}.json', imports.limits())
        incoming = package_conflicts.persona_signature(source['config'])
        if not isinstance(incoming['prompt'], str):
            raise ValueError('Invalid persona prompt')
    except (OSError, KeyError, TypeError, ValueError, zipfile.BadZipFile) as exc:
        raise HTTPException(409, 'The incoming persona source is unavailable. Start a new import to compare.') from exc
    result = await asyncio.to_thread(package_persona_comparison.comparison,
        {'name': row.name, **existing}, {'name': conflict['name'], **incoming})
    return JSONResponse(result, headers={'Cache-Control': 'private, no-store'})


@router.put('/{identifier}/upload', status_code=202)
async def upload(identifier: uuid.UUID, request: Request, db: DbSession, user: CurrentUser) -> dict[str, Any]:
    job = await owned(db, identifier, user.id)
    lock = int.from_bytes(identifier.bytes[:8], 'big', signed=True)
    if not await db.scalar(select(func.pg_try_advisory_xact_lock(lock))):
        raise HTTPException(409, 'An upload or import is already processing this request')
    if job.status not in {'uploading', 'failed'} or job.preflight:
        raise HTTPException(409, 'Use retry for an inspected upload or create a distinct import request')
    archive = imports.archive_path(identifier)
    archive.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = archive.with_suffix('.part')
    size, digest = 0, hashlib.sha256()
    try:
        with temporary.open('wb') as output:
            temporary.chmod(0o600)
            async for block in request.stream():
                size += len(block)
                if size > imports.limits().compressed:
                    raise HTTPException(413, 'Compressed package exceeds configured upload limit')
                await asyncio.to_thread(output.write, block)
                digest.update(block)
        temporary.replace(archive)
        job = await owned(db, identifier, user.id, lock=True)
        if job.status == 'cancelled':
            raise HTTPException(409, 'Import cancelled')
        job.status, job.sha256, job.error = 'validating', digest.hexdigest(), None
        job.progress = {'phase': 'uploaded', 'bytes': size}
        await db.commit()
        return payload(job)
    finally:
        temporary.unlink(missing_ok=True)


@router.post('/{identifier}/cancel')
async def cancel(identifier: uuid.UUID, db: DbSession, user: CurrentUser) -> dict[str, Any]:
    job = await owned(db, identifier, user.id, lock=True)
    if job.status not in {'completed', 'expired'}:
        job.status = 'cancelled'
    await db.commit()
    return payload(job)


@router.post('/{identifier}/retry', status_code=202)
async def retry(identifier: uuid.UUID, db: DbSession, user: CurrentUser) -> dict[str, Any]:
    job = await owned(db, identifier, user.id, lock=True)
    if job.status != 'failed' or job.expires_at <= datetime.now(UTC):
        raise HTTPException(409, 'Only an unexpired failed import can be retried')
    if not imports.archive_path(identifier).is_file():
        raise HTTPException(409, 'Upload archive bytes first')
    # Durable deterministic identities prevent duplicates after interruption.
    job.status, job.error = 'validating', None
    job.generation += 1
    await db.commit()
    return payload(job)


@router.post('/{identifier}/resolutions', status_code=202)
async def resolve_resources(identifier: uuid.UUID, command: ResourceChoices,
                            db: DbSession, user: CurrentUser) -> dict[str, Any]:
    job = await owned(db, identifier, user.id, lock=True)
    if job.status != 'review_required' or job.expires_at <= datetime.now(UTC):
        raise HTTPException(409, 'Only an unexpired import awaiting review can be resolved.')
    conflicts = {item['key']: item for item in job.preflight.get('conflicts', [])}
    seen = set()
    # Validate the complete request before changing any durable choices.
    selected = []
    for choice in command.choices:
        key = f'{choice.kind}:{choice.source_id}'
        if key in seen or key not in conflicts:
            raise HTTPException(422, 'Choose each pending resource once.')
        seen.add(key)
        if choice.action == 'reuse':
            candidate = next((candidate for candidate in conflicts[key]['candidates']
                if candidate['id'] == str(choice.destination_id)), None)
            if candidate is None or candidate['reuse_reason']:
                raise HTTPException(422, 'Choose an available, compatible existing resource.')
            if candidate['fingerprint'] != choice.fingerprint:
                raise HTTPException(409, 'The resource review changed. Refresh and choose again.')
            local_id = uuid.UUID(candidate['id'])
            provenance = {'action': 'reuse', 'destination_id': str(local_id),
                          'fingerprint': candidate['fingerprint']}
        else:
            name = (choice.name or '').strip()
            if not name:
                raise HTTPException(422, 'Enter a new resource name.')
            kind = 'mcp' if choice.kind == 'knowledge' else choice.kind
            local_id = uuid.uuid5(job.id, f'{kind}:{choice.source_id}')
            provenance = {'action': 'rename', 'name': name}
        selected.append((key, local_id, provenance))
    errors = await proposed_name_errors(db, job, command)
    if errors:
        raise HTTPException(422, {'message': 'Some resource names are unavailable. Choose new names before importing.',
                                  'errors': errors})
    for key, local_id, provenance in selected:
        row = await db.get(ImportedIdentity, (job.id, 'resource_choice', key))
        if row is None:
            db.add(ImportedIdentity(import_id=job.id, kind='resource_choice', source_id=key,
                                   local_id=local_id, provenance=provenance))
        else:
            row.local_id, row.provenance = local_id, provenance
    job.status, job.error = 'validating', None
    job.progress = {'phase': 'validating_choices'}
    job.generation += 1
    await db.commit()
    return payload(job)


@router.post('/{identifier}/validate-resource-names')
async def validate_resource_names(identifier: uuid.UUID, command: ResourceChoices,
                                   db: DbSession, user: CurrentUser) -> dict[str, Any]:
    job = await owned(db, identifier, user.id)
    if job.status != 'review_required' or job.expires_at <= datetime.now(UTC):
        raise HTTPException(409, 'Only an unexpired import awaiting review can be checked.')
    return {'errors': await proposed_name_errors(db, job, command)}


@router.get('/{identifier}/files')
async def files(identifier: uuid.UUID, db: DbSession, user: CurrentUser,
                offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)) -> dict[str, Any]:
    job = await owned(db, identifier, user.id)
    if not job.preflight or job.status in {'expired', 'cancelled'}:
        raise HTTPException(409, 'Source evidence unavailable')
    items = list(itertools.islice(package_source.records(identifier, 'files.jsonl', imports.limits()),
                                offset, offset + limit + 1))
    return {'items': items[:limit], 'next_offset': offset + limit if len(items) > limit else None}


@router.get('/{identifier}/identities')
async def identities(identifier: uuid.UUID, db: DbSession, user: CurrentUser,
                     offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)) -> list[dict[str, Any]]:
    await owned(db, identifier, user.id)
    rows = (await db.scalars(select(ImportedIdentity).where(ImportedIdentity.import_id == identifier)
                            .order_by(ImportedIdentity.kind, ImportedIdentity.source_id)
                            .offset(offset).limit(limit))).all()
    return [{'kind': row.kind, 'source_id': row.source_id, 'local_id': row.local_id,
             'provenance': row.provenance} for row in rows]


@router.get('/{identifier}/source', response_class=FileResponse, response_model=None)
async def source(identifier: uuid.UUID, db: DbSession, user: CurrentUser,
                 path: str | None = None) -> FileResponse | StreamingResponse:
    job = await owned(db, identifier, user.id)
    return source_response(job, path)


def source_response(job: PackageImport, path: str | None) -> FileResponse | StreamingResponse:
    if not job.preflight or job.status in {'expired', 'cancelled'}:
        raise HTTPException(409, 'Source evidence unavailable')
    target = imports.archive_path(job.id)
    if not target.is_file():
        raise HTTPException(404, 'Source file unavailable')
    headers = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}
    try:
        if path:
            name = member_path(path)
            with zipfile.ZipFile(target) as archive:
                if name not in archive.namelist():
                    raise HTTPException(404, 'Source file unavailable')
            headers['Content-Disposition'] = "attachment; filename*=utf-8''" + quote(PurePosixPath(name).name, safe='')
            return StreamingResponse(package_source.chunks(job.id, name),
                media_type='application/octet-stream', headers=headers)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return FileResponse(target, filename='experiment-package.zip', media_type='application/zip', headers=headers)


@router.get('/{identifier}/download', response_class=FileResponse, response_model=None)
async def download(identifier: uuid.UUID, token: str, db: DbSession,
                   path: str | None = None) -> FileResponse | StreamingResponse:
    try:
        claims = jwt.decode(token, get_settings().auth_secret_key, algorithms=['HS256'])
        if claims.get('type') != 'package_import_source' or claims.get('job') != str(identifier):
            raise ValueError('Invalid source token scope')
        owner_id = uuid.UUID(claims['sub'])
    except (jwt.InvalidTokenError, ValueError, KeyError) as exc:
        raise HTTPException(403, 'Source download link expired or invalid') from exc
    return source_response(await owned(db, identifier, owner_id), path)


@router.get('/{identifier}/readiness')
async def readiness(identifier: uuid.UUID, db: DbSession, user: CurrentUser) -> dict[str, Any]:
    from asaree.services.package_setup import setup_options

    job = await owned(db, identifier, user.id)
    if job.status != 'completed':
        raise HTTPException(409, 'Complete import before configuring the draft')
    return await setup_options(db, job)


class ConnectionSelection(BaseModel):
    kind: str
    source_id: str
    destination_id: uuid.UUID


@router.post('/{identifier}/connections')
async def select_destination(identifier: uuid.UUID, command: ConnectionSelection,
                             db: DbSession, user: CurrentUser) -> dict[str, Any]:
    from asaree.services.package_setup import select_connection, setup_options

    job = await owned(db, identifier, user.id, lock=True)
    if job.status != 'completed':
        raise HTTPException(409, 'Complete import before configuring the draft')
    try:
        await select_connection(db, job, command.kind, command.source_id, command.destination_id)
    except (ValueError, OSError) as exc:
        raise HTTPException(422, 'Choose an authorized compatible destination connection.') from exc
    await db.commit()
    return await setup_options(db, job)
