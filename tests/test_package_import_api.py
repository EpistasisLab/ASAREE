"""ZIP upload, retry and retained source downloads without external services."""
import shutil
import threading
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from test_package_import_validation import package

from asaree.api import package_imports as api
from asaree.models.package_import import PackageImport
from asaree.services import package_imports as imports
from asaree.services import package_source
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
