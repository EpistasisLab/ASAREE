"""ZIP upload, retry and retained source downloads without external services."""
import shutil
import threading
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from test_package_import_validation import package

from asaree.api import package_imports as api
from asaree.models.package_import import PackageImport
from asaree.services import package_conflicts, package_source
from asaree.services import package_imports as imports
from asaree.services.package_validation import Limits, digest, inspect


@pytest.fixture
def upload_job(tmp_path, monkeypatch):
    job = PackageImport(id=uuid.uuid4(), owner_id=uuid.uuid4(), request_key='zip-upload', status='uploading',
        preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(hours=1))
    db = SimpleNamespace(scalar=AsyncMock(return_value=True), commit=AsyncMock())
    root = tmp_path / 'scratch'
    retained = tmp_path / 'backups' / 'experiment-package.zip'
    monkeypatch.setattr(imports, 'directory', lambda identifier: root)
    monkeypatch.setattr(package_source, 'archive_path', lambda identifier: retained)
    monkeypatch.setattr(imports, 'limits', Limits)
    monkeypatch.setattr(api, 'owned', AsyncMock(return_value=job))
    return job, db, root


async def test_uploaded_zip_can_be_inspected_retried_and_downloaded(tmp_path, upload_job):
    job, db, root = upload_job
    source = tmp_path / 'source'
    source.mkdir()
    archive = package(source)
    data = archive.read_bytes()

    async def chunks():
        yield data[:17]
        yield data[17:]

    response = await api.upload(job.id, SimpleNamespace(stream=chunks), db, SimpleNamespace(id=job.owner_id))
    stored = imports.archive_path(job.id)
    assert stored.read_bytes() == data
    assert stored.stat().st_mode & 0o777 == 0o600
    assert response['status'] == 'validating'
    assert response['sha256'] == digest(archive)
    assert not stored.with_suffix('.part').exists()
    root.mkdir()
    job.preflight = inspect(stored, root / 'payload', Limits(), threading.Event())
    expected_member = (root / 'payload/publication/canvas.json').read_bytes()
    shutil.rmtree(root)  # Source evidence survives removal of the temporary extraction.
    job.status, job.generation = 'failed', 0
    retried = await api.retry(job.id, db, SimpleNamespace(id=job.owner_id))
    assert retried['status'] == 'validating'
    assert job.generation == 1
    job.status = 'queued'
    source_response = api.source_response(job, None)
    assert source_response.path == stored
    assert source_response.headers['content-type'] == 'application/zip'
    assert source_response.headers['content-disposition'] == 'attachment; filename="experiment-package.zip"'
    member_response = api.source_response(job, 'publication/canvas.json')
    content = b''.join([chunk async for chunk in member_response.body_iterator])
    assert content == expected_member
    assert member_response.headers['content-type'] == 'application/octet-stream'


def resource_conflict(source=None, existing=None):
    source, existing = source or str(uuid.uuid4()), existing or str(uuid.uuid4())
    return {'key': f'skill:{source}', 'kind': 'skill', 'source_id': source, 'name': 'existing-skill',
        'proposed_name': 'existing-skill', 'message': 'Name already exists',
        'candidates': [{'id': existing, 'name': 'existing-skill', 'contents_match': True,
                        'reuse_reason': None, 'fingerprint': 'reviewed-content'}]}


async def test_explicit_resource_choice_is_durable_before_revalidation(upload_job):
    job, db, _ = upload_job
    conflict = resource_conflict()
    job.status, job.generation = 'review_required', 0
    job.preflight = {'conflicts': [conflict]}
    recorded = []
    db.get, db.add = AsyncMock(return_value=None), recorded.append
    response = await api.resolve_resources(job.id, api.ResourceChoices(choices=[api.ResourceChoice(
        kind='skill', source_id=conflict['source_id'], action='reuse',
        destination_id=uuid.UUID(conflict['candidates'][0]['id']), fingerprint='reviewed-content')]),
        db, SimpleNamespace(id=job.owner_id))
    assert response['status'] == 'validating' and job.generation == 1
    assert len(recorded) == 1 and recorded[0].kind == 'resource_choice'
    assert recorded[0].provenance['action'] == 'reuse'
    assert str(recorded[0].local_id) == conflict['candidates'][0]['id']
    db.commit.assert_awaited_once()


@pytest.mark.parametrize('fault', ['foreign', 'changed', 'incompatible', 'duplicate', 'unknown', 'empty-name'])
async def test_resource_choices_are_validated_before_any_write(upload_job, fault):
    job, db, _ = upload_job
    conflict = resource_conflict()
    job.status, job.generation = 'review_required', 0
    job.preflight = {'conflicts': [conflict]}
    recorded = []
    db.get, db.add = AsyncMock(return_value=None), recorded.append
    choice = api.ResourceChoice(kind='skill', source_id=conflict['source_id'], action='reuse',
        destination_id=uuid.UUID(conflict['candidates'][0]['id']), fingerprint='reviewed-content')
    if fault == 'foreign':
        choice.destination_id = uuid.uuid4()
    elif fault == 'changed':
        choice.fingerprint = 'stale-content'
    elif fault == 'incompatible':
        conflict['candidates'][0]['reuse_reason'] = 'Different pinned data'
    elif fault == 'unknown':
        choice.source_id = str(uuid.uuid4())
    elif fault == 'empty-name':
        choice.action, choice.name = 'rename', ' '
    choices = [choice, choice] if fault == 'duplicate' else [choice]
    with pytest.raises(HTTPException):
        await api.resolve_resources(job.id, api.ResourceChoices(choices=choices), db, SimpleNamespace(id=job.owner_id))
    assert not recorded and job.status == 'review_required'
    db.get.assert_not_awaited()
    db.commit.assert_not_awaited()


@pytest.fixture
def name_review(upload_job, monkeypatch):
    job, db, _ = upload_job
    conflict = resource_conflict()
    job.status, job.generation = 'review_required', 0
    job.preflight = {'conflicts': [conflict], 'resource_names': [
        {key: conflict[key] for key in ('kind', 'source_id', 'name')},
        {'kind': 'skill', 'source_id': 'other-incoming-skill', 'name': 'incoming-only'}]}
    monkeypatch.setattr(package_conflicts, 'load_choices', AsyncMock(return_value={}))
    candidates = AsyncMock(return_value=[])
    monkeypatch.setattr(package_conflicts, 'candidates', candidates)

    @asynccontextmanager
    async def resources(**kwargs):
        yield db

    monkeypatch.setattr(api, 'system_session', resources)
    db.get, db.add = AsyncMock(), AsyncMock()
    return job, db, conflict, candidates


@pytest.mark.parametrize('kind', ['dataset', 'persona', 'skill', 'mcp', 'knowledge'])
async def test_name_availability_checks_existing_owned_resources_before_import(name_review, kind):
    job, db, conflict, candidates = name_review
    conflict['kind'], conflict['key'] = kind, f'{kind}:{conflict["source_id"]}'
    conflict['resource'] = {'knowledge_kind': 'document'} if kind == 'knowledge' else {}
    job.preflight['resource_names'] = []
    candidates.return_value = [SimpleNamespace(id=uuid.uuid4())]
    choice = api.ResourceChoice(kind=kind, source_id=conflict['source_id'], action='rename', name=' taken-name ')
    result = await api.validate_resource_names(job.id, api.ResourceChoices(choices=[choice]), db,
                                               SimpleNamespace(id=job.owner_id))
    assert 'already exists' in result['errors'][conflict['key']]
    assert candidates.call_args.args[4] == 'taken-name'
    assert job.status == 'review_required' and job.generation == 0
    db.add.assert_not_called()
    db.get.assert_not_awaited()
    db.commit.assert_not_awaited()


async def test_name_availability_checks_nonconflicting_packaged_names(name_review):
    job, db, conflict, candidates = name_review
    result = await api.validate_resource_names(job.id, api.ResourceChoices(choices=[api.ResourceChoice(
        kind='skill', source_id=conflict['source_id'], action='rename', name='incoming-only')]), db,
        SimpleNamespace(id=job.owner_id))
    assert 'Another incoming resource' in result['errors'][conflict['key']]
    candidates.assert_not_awaited()


async def test_submit_rechecks_names_before_writing_any_choices(name_review):
    job, db, conflict, candidates = name_review
    command = api.ResourceChoices(choices=[api.ResourceChoice(kind='skill', source_id=conflict['source_id'],
                                                           action='rename', name='available-name')])
    assert await api.validate_resource_names(job.id, command, db, SimpleNamespace(id=job.owner_id)) == {'errors': {}}
    # Someone else registers that name after the live check succeeded.
    candidates.return_value = [SimpleNamespace(id=uuid.uuid4())]
    with pytest.raises(HTTPException) as error:
        await api.resolve_resources(job.id, command, db, SimpleNamespace(id=job.owner_id))
    assert error.value.status_code == 422 and conflict['key'] in error.value.detail['errors']
    db.add.assert_not_called()
    db.get.assert_not_awaited()
    db.commit.assert_not_awaited()
    assert job.status == 'review_required' and job.generation == 0


async def test_bundle_name_availability_uses_normalized_folder_names(name_review):
    job, db, conflict, candidates = name_review
    conflict.update(kind='knowledge', key=f'knowledge:{conflict["source_id"]}',
                    resource={'knowledge_kind': 'bundle'})
    job.preflight['resource_names'] = [
        {'kind': 'knowledge', 'source_id': conflict['source_id'], 'name': 'source-folder', 'knowledge_kind': 'bundle'},
        {'kind': 'knowledge', 'source_id': 'other', 'name': 'new-folder', 'knowledge_kind': 'bundle'}]
    result = await api.validate_resource_names(job.id, api.ResourceChoices(choices=[api.ResourceChoice(
        kind='knowledge', source_id=conflict['source_id'], action='rename', name='New Folder')]), db,
        SimpleNamespace(id=job.owner_id))
    assert 'Another incoming resource' in result['errors'][conflict['key']]
    candidates.assert_not_awaited()


@pytest.mark.parametrize('kind,name,data', [
    ('skill', 'Invalid Name', {}), ('skill', '   ', {}),
    ('knowledge', 'parent/child', {'knowledge_kind': 'bundle'}),
])
async def test_name_availability_applies_the_workers_native_name_rules(name_review, kind, name, data):
    job, db, conflict, candidates = name_review
    conflict.update(kind=kind, key=f'{kind}:{conflict["source_id"]}', resource=data)
    job.preflight['resource_names'] = []
    result = await api.validate_resource_names(job.id, api.ResourceChoices(choices=[api.ResourceChoice(
        kind=kind, source_id=conflict['source_id'], action='rename', name=name)]), db,
        SimpleNamespace(id=job.owner_id))
    assert result['errors'][conflict['key']]
    candidates.assert_not_awaited()


@pytest.mark.parametrize('fault', ['expired', 'completed', 'unknown', 'duplicate'])
async def test_name_availability_rejects_nonpending_resources(name_review, fault):
    job, db, conflict, candidates = name_review
    choice = api.ResourceChoice(kind='skill', source_id=conflict['source_id'], action='rename', name='new-name')
    if fault == 'expired':
        job.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    elif fault == 'completed':
        job.status = 'completed'
    elif fault == 'unknown':
        choice.source_id = 'not-in-this-import'
    with pytest.raises(HTTPException):
        await api.validate_resource_names(job.id, api.ResourceChoices(choices=[choice, choice]
            if fault == 'duplicate' else [choice]), db, SimpleNamespace(id=job.owner_id))
    candidates.assert_not_awaited()
    db.commit.assert_not_awaited()
