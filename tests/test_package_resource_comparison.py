"""Resource-specific comparisons preserve native validation and ownership boundaries."""
import base64
import hashlib
import json
import uuid
import zipfile
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from motoro.models.mcp_server import MCPServerConfig
from motoro.models.skill import Skill, SkillFile
from test_package_resource_registration import dataset_payload, knowledge_payload, skill_payload
from test_package_resource_registration import registration as _registration

from asaree.api import package_imports as api
from asaree.services import datasets, okf_documents, package_conflicts, package_source
from asaree.services import package_resource_comparison as comparison
from asaree.services.package_validation import Limits

registration = _registration


def retain(importer, monkeypatch):
    archive = importer.root.parent / 'source.zip'
    with zipfile.ZipFile(archive, 'w') as output:
        for path in importer.root.rglob('*'):
            if path.is_file():
                output.write(path, path.relative_to(importer.root).as_posix())
    monkeypatch.setattr(package_source, 'archive_path', lambda identifier: archive)
    return archive


def test_file_changes_are_aligned_and_binary_content_is_not_diffed():
    old = {'same.md': b'Same\n', 'changed.md': b'Old\r\n', 'removed.md': b'Removed', 'binary.bin': b'\xff\x00'}
    new = {'same.md': b'Same\n', 'changed.md': b'New\n', 'added.md': b'Added', 'binary.bin': b'\xff\x01'}
    files, text = comparison.compare_files(old, new, 'changed.md')
    assert {file['path']: file['status'] for file in files} == {
        'same.md': 'equal', 'changed.md': 'changed', 'removed.md': 'removed',
        'added.md': 'added', 'binary.bin': 'changed'}
    binary = next(file for file in files if file['path'] == 'binary.bin')
    assert not binary['can_diff'] and binary['existing']['bytes'] == 2
    assert binary['existing']['sha256'] != binary['incoming']['sha256']
    assert text['rows'][0]['existing']['text'] == 'Old\r\n'
    assert text['rows'][0]['incoming']['text'] == 'New\n'
    for path in ('binary.bin', '../not-listed', 'missing.md'):
        with pytest.raises(ValueError, match='listed'):
            comparison.compare_files(old, new, path)


async def test_skill_comparison_reuses_native_rendering_and_parsing(registration, monkeypatch):
    importer, _, _, _ = registration
    source = skill_payload(importer.root, resources=[('reference.md', b'New reference\n'), ('binary.bin', b'\xff\x00')])
    existing = Skill(id=uuid.uuid4(), owner_id=importer.job.owner_id, name='source-skill',
        description='Import me', body='Old instructions', frontmatter={}, files=[
            SkillFile(path='reference.md', content='Old reference\n', encoding='utf-8'),
            SkillFile(path='binary.bin', content=base64.b64encode(b'\xff\x01').decode(), encoding='base64'),
            SkillFile(path='.env', content='private-token', encoding='utf-8')])
    archive = retain(importer, monkeypatch)
    original = archive.read_bytes()
    resource = package_conflicts.Resource('skill', source, existing.name, {'directory': f'resources/skills/{source}'})
    result = comparison.build(importer.job, resource, existing, None, Limits(), 'reference.md')
    assert {file['path'] for file in result['files']} == {'SKILL.md', 'reference.md', 'binary.bin'}
    assert result['text']['rows'][0]['incoming']['text'] == 'New reference\n'
    assert 'private-token' not in json.dumps(result)
    assert existing.body == 'Old instructions' and archive.read_bytes() == original


@pytest.mark.parametrize('kind', ['document', 'bundle'])
async def test_knowledge_files_use_normalized_document_names(registration, monkeypatch, kind):
    importer, _, resources, _ = registration
    source = knowledge_payload(importer.root, kind, b'---\ntitle: Source concept\n---\nKnowledge\r\n')
    await importer.servers(resources)
    row = resources.added[0]
    resource = next(item for item in package_conflicts.source_resources(importer.root, Limits())
                    if item.source_id == source)
    retain(importer, monkeypatch)
    signature = package_conflicts.existing_signature(resource, row)
    result = comparison.build(importer.job, resource, row, signature, Limits(), 'concept.md')
    assert result['text']['prompts_match'] is True
    assert all(file['status'] == 'equal' for file in result['files'])


async def test_dataset_summary_checks_original_data_without_exposing_rows(registration, monkeypatch):
    importer, product, _, _ = registration
    raw = b'x,y\n1,0\n2,1\n'
    dataset_payload(importer.root, raw, 'y')
    existing = await datasets.create_dataset(product, name='Source dataset', csv_bytes=raw,
                                             target_column='y', owner_id=importer.job.owner_id)
    resource = package_conflicts.source_resources(importer.root, Limits())[0]
    resource.data['pins'][0].update(raw_sha256=hashlib.sha256(raw).hexdigest(), mode='whole_dataset', split_id=None)
    retain(importer, monkeypatch)
    signature = package_conflicts.existing_signature(resource, existing)
    result = comparison.build(importer.job, resource, existing, signature, Limits())
    fields = {item['label']: item for item in result['fields']}
    assert fields['Row count']['existing'] == fields['Row count']['incoming'] == 2
    assert fields['Columns']['incoming'] == ['x', 'y']
    assert fields['Column types']['match'] is True
    assert fields['Target column']['match'] is True
    assert fields['Original data SHA-256']['match'] is True
    assert not result['files'] and result['text'] is None
    resource.data['pins'][0]['train_artifact'] = {'sha256': 'different'}
    resource.data['pins'][0]['split_id'] = str(uuid.uuid4())
    result = comparison.build(importer.job, resource, existing, signature, Limits())
    fields = {item['label']: item for item in result['fields']}
    assert fields['Split selection']['match'] is False
    assert fields['Train SHA-256']['match'] is None  # unavailable is never an exact match


def test_large_csv_preview_does_not_claim_a_complete_row_count():
    summary = comparison.csv_summary(b'x,y\n1,0\n2,1\n', complete=False)
    assert summary['rows'] is None and summary['sampled'] and summary['columns'] == ['x', 'y']


def test_mcp_summary_compares_required_tools_without_disclosing_connection_secrets():
    resource = package_conflicts.Resource('mcp', 'source', 'Server', {
        'transport': 'http', 'required_tool_names': ['read', 'missing']})
    existing = SimpleNamespace(transport='http', command=None, url='https://secret-token@example.test',
        is_system=False, capabilities={'tools': [{'name': 'read'}, {'name': 'extra'}]},
        env={'PASSWORD': 'private'}, headers={'Authorization': 'secret'}, config_revision=1)
    fields = {item['label']: item for item in comparison.mcp_fields(resource, existing)}
    assert fields['Missing required tools']['existing'] == ['missing']
    assert fields['Required tools']['match'] is False
    assert fields['Compatible with requirements']['existing'] is False
    assert fields['Credentials and connection details']['match'] is None
    serialized = json.dumps(fields)
    assert 'secret-token' not in serialized and 'PASSWORD' not in serialized and 'Authorization' not in serialized


def configure_review(registration, resource, existing, monkeypatch):
    importer, product, resources, _ = registration
    source = resource.source_id
    signature = package_conflicts.existing_signature(resource, existing)
    fingerprint = package_conflicts.resource_fingerprint(existing, signature)
    job = importer.job
    job.status, job.expires_at = 'review_required', datetime.now(UTC) + timedelta(hours=1)
    job.preflight = {'conflicts': [{'kind': resource.kind, 'source_id': source, 'name': resource.name,
        'resource': resource.data,
        'candidates': [{'id': str(existing.id), 'fingerprint': fingerprint}]}]}
    monkeypatch.setattr(api, 'owned', AsyncMock(return_value=job))
    candidates = AsyncMock(return_value=[existing])
    monkeypatch.setattr(package_conflicts, 'candidates', candidates)

    @asynccontextmanager
    async def session(**kwargs):
        yield resources

    monkeypatch.setattr(api, 'system_session', session)
    retain(importer, monkeypatch)
    return job, product, resources, source, existing, fingerprint, candidates


@pytest.fixture
def reviewed_skill(registration, monkeypatch):
    importer, _, _, _ = registration
    source = skill_payload(importer.root, resources=[('reference.md', b'Incoming')])
    existing = Skill(id=uuid.uuid4(), owner_id=importer.job.owner_id, name='source-skill', description='Import me',
                     body='Existing', frontmatter={}, files=[])
    resource = package_conflicts.Resource('skill', source, existing.name, {'directory': f'resources/skills/{source}'})
    return configure_review(registration, resource, existing, monkeypatch)


async def test_resource_endpoint_rechecks_candidate_and_returns_only_requested_file(reviewed_skill):
    job, db, resources, source, existing, fingerprint, candidates = reviewed_skill
    response = await api.compare_resource(job.id, 'skill', source, existing.id, fingerprint,
        db, SimpleNamespace(id=job.owner_id))
    result = json.loads(response.body)
    assert result['text'] is None and result['files']
    assert 'Incoming' not in json.dumps(result)
    assert response.headers['cache-control'] == 'private, no-store'
    assert candidates.call_args.kwargs['identifier'] == existing.id
    response = await api.compare_resource(job.id, 'skill', source, existing.id, fingerprint,
        db, SimpleNamespace(id=job.owner_id), path='reference.md')
    result = json.loads(response.body)
    assert result['text']['rows'][0]['incoming']['text'] == 'Incoming'
    assert not resources.added


@pytest.mark.parametrize('fault', ['stale', 'unavailable', 'foreign', 'source', 'path'])
async def test_resource_endpoint_does_not_serve_stale_or_unreviewed_content(reviewed_skill, fault):
    job, db, _, source, existing, fingerprint, candidates = reviewed_skill
    identifier = existing.id
    if fault == 'stale':
        existing.body = 'Changed after review'
    elif fault == 'unavailable':
        candidates.return_value = []
    elif fault == 'foreign':
        identifier = uuid.uuid4()
    elif fault == 'source':
        source = '../other'
    with pytest.raises(HTTPException) as error:
        await api.compare_resource(job.id, 'skill', source, identifier, fingerprint, db,
            SimpleNamespace(id=job.owner_id), path='../private' if fault == 'path' else None)
    assert error.value.status_code in {404, 409}


@pytest.mark.parametrize('denied', [False, True])
async def test_knowledge_endpoint_requires_normal_export_authorization(registration, monkeypatch, denied):
    importer, _, resources, _ = registration
    raw = b'---\ntitle: Source concept\n---\nKnowledge\n'
    source = knowledge_payload(importer.root, 'document', raw)
    existing = await okf_documents.register_document(owner_id=importer.job.owner_id, text=raw.decode(),
                                                     db=resources, connect=False)
    resource = next(item for item in package_conflicts.source_resources(importer.root, Limits())
                    if item.source_id == source)
    job, db, _, _, _, fingerprint, _ = configure_review(registration, resource, existing, monkeypatch)
    authorize = AsyncMock(side_effect=ValueError('Operator grant required') if denied else None)
    monkeypatch.setattr(api, 'authorize_knowledge_export', authorize)
    if denied:
        with pytest.raises(HTTPException) as error:
            await api.compare_resource(job.id, 'knowledge', source, existing.id, fingerprint, db,
                SimpleNamespace(id=job.owner_id), path='concept.md')
        assert error.value.status_code == 409
    else:
        response = await api.compare_resource(job.id, 'knowledge', source, existing.id, fingerprint, db,
            SimpleNamespace(id=job.owner_id), path='concept.md')
        assert json.loads(response.body)['text']['prompts_match'] is True
    authorize.assert_awaited_once()
    assert authorize.call_args.args[2] == job.owner_id
    assert authorize.call_args.kwargs['external'] is False


async def test_mcp_endpoint_omits_connection_values(registration, monkeypatch):
    importer, _, _, _ = registration
    existing = MCPServerConfig(id=uuid.uuid4(), owner_id=importer.job.owner_id, name='MCP', transport='http',
        command=None, url='https://private:token@example.test', capabilities={'tools': [{'name': 'read'}]},
        config_revision=1, is_system=False)
    resource = package_conflicts.Resource('mcp', str(uuid.uuid4()), 'MCP', {'transport': 'http',
        'required_tool_names': ['read']})
    job, db, _, source, _, fingerprint, _ = configure_review(registration, resource, existing, monkeypatch)
    response = await api.compare_resource(job.id, 'mcp', source, existing.id, fingerprint, db,
                                         SimpleNamespace(id=job.owner_id))
    assert 'private' not in response.body.decode() and 'token' not in response.body.decode()
    assert json.loads(response.body)['files'] == []


async def test_dataset_endpoint_keeps_reuse_compatibility_checks_intact(registration, monkeypatch):
    importer, product, _, _ = registration
    raw = b'x,y\n1,0\n2,1\n'
    source = dataset_payload(importer.root, raw, 'y')
    existing = await datasets.create_dataset(product, name='Source dataset', csv_bytes=raw,
                                             target_column='y', owner_id=importer.job.owner_id)
    resource = package_conflicts.source_resources(importer.root, Limits())[0]
    resource.data['pins'][0].update(raw_sha256='different-original', mode='whole_dataset', split_id=None)
    job, db, _, _, _, fingerprint, _ = configure_review(registration, resource, existing, monkeypatch)
    signature = package_conflicts.dataset_signature(existing)
    before = package_conflicts.dataset_reuse_reason(resource, signature)
    response = await api.compare_resource(job.id, 'dataset', source, existing.id, fingerprint, db,
                                         SimpleNamespace(id=job.owner_id))
    assert before == package_conflicts.dataset_reuse_reason(resource, package_conflicts.dataset_signature(existing))
    assert 'original dataset data differs' in before
    assert any(field['match'] is False for field in json.loads(response.body)['fields'])
