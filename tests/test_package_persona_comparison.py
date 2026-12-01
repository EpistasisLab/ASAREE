"""Exact diff rendering data and owner-scoped access to packaged persona prompts."""
import json
import uuid
import zipfile
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from test_package_import_api import upload_job as _upload_job

from asaree.api import package_imports as api
from asaree.models.persona import Persona
from asaree.services import package_conflicts, package_persona_comparison, package_source

upload_job = _upload_job


def prompt(text, **metadata):
    return {'prompt': text, 'name': 'Analyst', 'description': None, 'filename': None, **metadata}


@pytest.mark.parametrize('existing,incoming,changes', [
    ('Same\n', 'Same\n', ['equal']),
    ('First\nLast\n', 'First\nAdded\nLast\n', ['equal', 'added', 'equal']),
    ('Removed\nSame\n', 'Same\n', ['removed', 'equal']),
    ('Old\n', 'New\n', ['changed']),
    ('Same\r\n', 'Same\n', ['changed']),
    ('Same\n', 'Same', ['changed']),
    ('', '', []),
    ('', '<script>not HTML</script>', ['added']),
])
def test_comparison_preserves_every_character_and_aligns_changed_lines(existing, incoming, changes):
    result = package_persona_comparison.comparison(prompt(existing), prompt(incoming))
    assert [row['change'] for row in result['rows']] == changes
    assert ''.join(row['existing']['text'] for row in result['rows'] if row['existing']) == existing
    assert ''.join(row['incoming']['text'] for row in result['rows'] if row['incoming']) == incoming
    assert result['prompts_match'] == (existing == incoming)
    assert not result['truncated']
    for side, source in [('existing', existing), ('incoming', incoming)]:
        values = [row[side] for row in result['rows'] if row[side]]
        assert [line['number'] for line in values] == list(range(1, len(values) + 1))
        if values:
            assert values[-1]['no_final_newline'] == (not source.endswith(('\r', '\n')))


@pytest.mark.parametrize('limit', ['characters', 'lines'])
def test_large_comparisons_have_an_explicit_bounded_preview(monkeypatch, limit):
    monkeypatch.setattr(package_persona_comparison, 'MAX_CHARACTERS', 7 if limit == 'characters' else 100)
    monkeypatch.setattr(package_persona_comparison, 'MAX_LINES', 1 if limit == 'lines' else 100)
    result = package_persona_comparison.comparison(prompt('Same\nChanged later\n'), prompt('Same\nDifferent later\n'))
    assert result['truncated'] and not result['prompts_match']
    assert all(not line['no_final_newline'] for row in result['rows']
               for line in (row['existing'], row['incoming']) if line)


@pytest.fixture
def persona_review(upload_job, monkeypatch):
    job, db, root = upload_job
    existing = Persona(id=uuid.uuid4(), owner_id=job.owner_id, name='Analyst', prompt='Use evidence.\r\n',
                       description='Registered description', source_filename='analyst.md')
    signature = {'prompt': existing.prompt, 'description': existing.description, 'filename': existing.source_filename}
    fingerprint = package_conflicts.resource_fingerprint(existing, signature)
    source_id = 'source-persona'
    job.status = 'review_required'
    job.preflight = {'conflicts': [{'kind': 'persona', 'source_id': source_id, 'name': 'Analyst',
        'candidates': [{'id': str(existing.id), 'fingerprint': fingerprint}]}]}
    source = package_source.archive_path(job.id)
    source.parent.mkdir(parents=True)
    with zipfile.ZipFile(source, 'w') as archive:
        archive.writestr(f'resources/personas/{source_id}.json', json.dumps({'name': 'Analyst', 'config': {
            'persona_text': 'Use evidence.\n', 'persona_description': 'Incoming description', 'persona_file': None}}))
    get_persona = AsyncMock(return_value=existing)
    monkeypatch.setattr(api.personas, 'get_persona', get_persona)
    return job, db, root, existing, fingerprint, source_id, get_persona


async def test_comparison_reads_retained_zip_on_demand_without_creating_storage(persona_review):
    job, db, root, existing, fingerprint, source_id, get_persona = persona_review
    source = package_source.archive_path(job.id)
    original = source.read_bytes()
    response = await api.compare_persona(job.id, source_id, existing.id, fingerprint, db,
                                        SimpleNamespace(id=job.owner_id))
    result = json.loads(response.body)
    assert result['rows'][0]['existing']['text'] == 'Use evidence.\r\n'
    assert result['rows'][0]['incoming']['text'] == 'Use evidence.\n'
    assert result['existing']['description'] == 'Registered description'
    assert result['incoming']['description'] == 'Incoming description'
    assert response.headers['cache-control'] == 'private, no-store'
    get_persona.assert_awaited_once_with(db, existing.id, owner_id=job.owner_id)
    api.owned.assert_awaited_once_with(db, job.id, job.owner_id)
    assert not root.exists() and source.read_bytes() == original
    db.commit.assert_not_awaited()


@pytest.mark.parametrize('fault', [
    'candidate', 'fingerprint', 'changed', 'deleted', 'expired', 'source', 'kind', 'status', 'archive'])
async def test_comparison_rejects_stale_or_unavailable_review(persona_review, fault):
    job, db, _, existing, fingerprint, source_id, get_persona = persona_review
    candidate_id = existing.id
    if fault == 'candidate':
        candidate_id = uuid.uuid4()
    elif fault == 'fingerprint':
        fingerprint = 'not-the-reviewed-content'
    elif fault == 'changed':
        existing.prompt += 'New instructions'
    elif fault == 'deleted':
        get_persona.return_value = None
    elif fault == 'expired':
        job.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    elif fault == 'source':
        source_id = '../another-source'
    elif fault == 'kind':
        job.preflight['conflicts'][0]['kind'] = 'skill'
    elif fault == 'status':
        job.status = 'completed'
    else:
        package_source.archive_path(job.id).unlink()
    with pytest.raises(HTTPException) as error:
        await api.compare_persona(job.id, source_id, candidate_id, fingerprint, db, SimpleNamespace(id=job.owner_id))
    assert error.value.status_code in {404, 409}
    db.commit.assert_not_awaited()


async def test_comparison_cannot_read_another_owners_import(persona_review):
    job, db, _, existing, fingerprint, source_id, get_persona = persona_review
    api.owned.side_effect = HTTPException(404, 'Import not found')
    with pytest.raises(HTTPException, match='Import not found'):
        await api.compare_persona(job.id, source_id, existing.id, fingerprint, db, SimpleNamespace(id=uuid.uuid4()))
    get_persona.assert_not_awaited()
