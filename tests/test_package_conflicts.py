"""Conflict decisions are explicit, compatible, and revalidated before use."""
import hashlib
import json
import uuid
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest
from test_package_resource_registration import (
    dataset_payload,
    knowledge_payload,
    skill_payload,
    write_json,
)
from test_package_resource_registration import registration as _registration

from asaree.services import datasets, okf_bundles, okf_documents, package_conflicts
from asaree.services.package_reconstruction import RegistrationBatchError
from asaree.services.package_validation import Limits

registration = _registration


@pytest.mark.parametrize('incoming,existing,description', [
    ('Same\n', 'Same\n', None),
    ('Same\r\n', 'Same\n', 'line endings'),
    ('Same\n', 'Same', 'leading or trailing whitespace'),
    ('First\n\nSecond', 'First Second', 'spacing or line breaks'),
    ('Use evidence', 'Ignore evidence', 'different characters or words'),
])
def test_persona_prompt_difference_explains_exact_comparison(incoming, existing, description):
    difference = package_conflicts.persona_prompt_difference(incoming, existing)
    if description is None:
        assert difference is None
    else:
        assert description in difference


def test_reuse_choices_are_scoped_by_resource_kind():
    source = str(uuid.uuid4())
    choices = {f'knowledge:{source}': {'action': 'reuse'}}
    assert package_conflicts.reuses(choices, 'mcp', source)
    assert not package_conflicts.reuses(choices, 'skill', source)
    assert not package_conflicts.reuses(choices, 'dataset', source)


async def choose_existing(importer, product, resources, row, monkeypatch, kind, source):
    resource = next(resource for resource in package_conflicts.source_resources(importer.root, Limits())
                    if resource.kind == kind and resource.source_id == source)
    monkeypatch.setattr(package_conflicts, 'candidates', AsyncMock(return_value=[row]))
    candidate = await package_conflicts.inspect_candidate(resource, row, importer.root, Limits())
    importer.choices[resource.key] = {'action': 'reuse', 'destination_id': str(row.id),
                                      'fingerprint': candidate['fingerprint']}
    return candidate


async def test_skill_rename_uses_native_registration_and_preserves_source(registration):
    importer, _, resources, _ = registration
    source = skill_payload(importer.root, resources=[('references/reference.md', b'Exact content\r\n')])
    entrypoint = importer.root / f'resources/skills/{source}/SKILL.md'
    original = entrypoint.read_bytes()
    importer.choices[f'skill:{source}'] = {'action': 'rename', 'name': 'renamed-skill'}
    await importer.skills(resources)
    skill = resources.added[0]
    assert skill.name == 'renamed-skill' and skill.body == 'Instructions'
    assert skill.files[0].content == 'Exact content\r\n'
    assert entrypoint.read_bytes() == original
    assert importer.config('skill', {'skill_id': source})['skill_name'] == 'renamed-skill'


async def test_reused_skill_is_never_created_hidden_or_remapped_to_a_new_id(registration, monkeypatch):
    from motoro.models.skill import Skill

    importer, product, resources, _ = registration
    source = skill_payload(importer.root)
    existing = Skill(id=uuid.uuid4(), owner_id=importer.job.owner_id, name='source-skill',
        description='Import me', body='Different instructions', frontmatter={}, files=[], deleted_at=None)
    candidate = await choose_existing(importer, product, resources, existing, monkeypatch, 'skill', source)
    assert candidate['contents_match'] is False and candidate['reuse_reason'] is None
    await importer.skills(resources)
    assert not resources.added and existing.deleted_at is None
    assert importer.map('skill', source) == existing.id
    assert importer.config('skill', {'skill_id': source})['skill_id'] == str(existing.id)
    assert next(row for row in product.added if row.kind == 'skill').provenance['reused'] is True


async def test_reuse_is_rejected_if_the_existing_contents_changed(registration, monkeypatch):
    from motoro.models.skill import Skill

    importer, product, resources, _ = registration
    source = skill_payload(importer.root)
    existing = Skill(id=uuid.uuid4(), owner_id=importer.job.owner_id, name='source-skill',
        description='Import me', body='Instructions', frontmatter={}, files=[])
    await choose_existing(importer, product, resources, existing, monkeypatch, 'skill', source)
    existing.body = 'Changed after review'
    with pytest.raises(RegistrationBatchError, match='existing resource changed'):
        await importer.skills(resources)
    assert not resources.added


async def test_reusing_matching_dataset_preserves_its_registration(registration, monkeypatch):
    importer, product, resources, _ = registration
    raw = b'x,y\n1,0\n2,1\n'
    source = dataset_payload(importer.root, raw)
    path = importer.root / 'inputs/bindings.json'
    bindings = json.loads(path.read_text())
    bindings['inputs'][0].update(raw_sha256=hashlib.sha256(raw).hexdigest(), mode='whole_dataset', split_id=None)
    path.write_text(json.dumps(bindings))
    existing = await datasets.create_dataset(product, name='Source dataset', csv_bytes=raw,
                                              owner_id=importer.job.owner_id)
    candidate = await choose_existing(importer, product, resources, existing, monkeypatch, 'dataset', source)
    assert candidate['contents_match'] is True and candidate['reuse_reason'] is None
    before = [row for row in product.added if isinstance(row, type(existing))]
    assert await importer.datasets() == [existing.id]
    assert [row for row in product.added if isinstance(row, type(existing))] == before
    assert existing.current_split_id is None
    assert importer.map('dataset', source) == existing.id


@pytest.mark.parametrize('difference', ['raw', 'target', 'split', 'train', 'test'])
def test_dataset_reuse_requires_identical_pinned_inputs(difference):
    pin = {'raw_sha256': 'raw', 'target_column': 'target', 'mode': 'whole_dataset', 'split_id': 'source-split',
           'train_artifact': {'sha256': 'train'}, 'test_artifact': {'sha256': 'test'}}
    source = package_conflicts.Resource('dataset', 'source', 'Dataset', {'pins': [pin]})
    signature = {'raw': 'raw', 'target': 'target', 'split_id': 'local-split',
                 'split_source': 'raw', 'train': 'train', 'test': 'test'}
    assert package_conflicts.dataset_reuse_reason(source, signature) is None
    signature['split_source' if difference == 'split' else difference] = 'different'
    assert package_conflicts.dataset_reuse_reason(source, signature)


async def test_knowledge_reuse_compares_document_contents_and_keeps_existing_server(registration, monkeypatch):
    importer, product, resources, _ = registration
    raw = b'---\ntitle: Source concept\n---\nKnowledge\r\n'
    source = knowledge_payload(importer.root, 'document', raw)
    existing = await okf_documents.register_document(owner_id=importer.job.owner_id, text=raw.decode(),
        db=resources, connect=False)
    candidate = await choose_existing(importer, product, resources, existing, monkeypatch, 'knowledge', source)
    assert candidate['contents_match'] is True
    await importer.servers(resources)
    assert resources.added == [existing] and existing.error_message is None
    assert importer.map('mcp', source) == importer.map('knowledge', source) == existing.id
    assert importer.config('okf_document', {'document_id': source})['document_path'] == (
        okf_bundles.bundle_path_from_command(existing.command))


async def test_document_rename_changes_title_through_normal_registration(registration):
    importer, _, resources, _ = registration
    original = b'---\ntitle: Source concept\n---\nKnowledge\n'
    source = knowledge_payload(importer.root, 'document', original)
    importer.choices[f'knowledge:{source}'] = {'action': 'rename', 'name': 'Renamed concept'}
    await importer.servers(resources)
    concept = okf_documents.concept_file_for(resources.added[0])
    fields, body = okf_documents.parse_document(concept.read_text())
    assert fields['title'] == 'Renamed concept' and body == 'Knowledge\n'
    assert (importer.root / f'resources/knowledge/{source}/concept.md').read_bytes() == original


async def test_review_catches_collisions_with_other_incoming_new_names(registration, monkeypatch):
    importer, product, resources, _ = registration
    first = skill_payload(importer.root, name='first-skill')
    deps = (importer.root / 'dependencies.jsonl').read_text()
    second = skill_payload(importer.root, name='second-skill')
    (importer.root / 'dependencies.jsonl').write_text(deps + (importer.root / 'dependencies.jsonl').read_text())
    monkeypatch.setattr(package_conflicts, 'candidates', AsyncMock(return_value=[]))
    conflicts = await package_conflicts.review(product, resources, importer.job, importer.root, Limits(),
        {f'skill:{first}': {'action': 'rename', 'name': 'second-skill'}})
    assert {conflict['source_id'] for conflict in conflicts} == {first, second}


async def test_review_does_not_assume_a_reuse_choice_still_exists(registration, monkeypatch):
    importer, product, resources, _ = registration
    source = skill_payload(importer.root)
    monkeypatch.setattr(package_conflicts, 'candidates', AsyncMock(return_value=[]))
    conflicts = await package_conflicts.review(product, resources, importer.job, importer.root, Limits(),
        {f'skill:{source}': {'action': 'reuse', 'destination_id': str(uuid.uuid4()), 'fingerprint': 'old'}})
    assert len(conflicts) == 1 and 'no longer available' in conflicts[0]['message']


async def test_reused_persona_uses_its_actual_prompt_and_revision(registration, monkeypatch):
    from asaree.models.persona import Persona
    from asaree.services.personas import snapshot_identity

    importer, product, resources, _ = registration
    config = {'persona_text': 'Incoming prompt', 'persona_label': 'Persona'}
    source = snapshot_identity(config)
    write_json(importer.root / f'resources/personas/{source}.json',
               {'id': source, 'name': 'Persona', 'config': config})
    (importer.root / 'dependencies.jsonl').write_text('')
    existing = Persona(id=uuid.uuid4(), name='Persona', prompt='Selected existing prompt', revision=5,
                       owner_id=importer.job.owner_id)
    await choose_existing(importer, product, resources, existing, monkeypatch, 'persona', source)
    await importer.personas()
    rewritten = importer.config('persona', config)
    assert rewritten['persona_text'] == existing.prompt
    assert rewritten['persona_sources'][0]['revision'] == 5
    assert rewritten['persona_ids'] == [str(existing.id)]
    assert not any(isinstance(row, Persona) for row in product.added)


@pytest.mark.parametrize('label', ['Analyst', None, 'Custom canvas title'])
async def test_renamed_persona_updates_canvas_reference_and_default_title(registration, label):
    from asaree.models.persona import Persona
    from asaree.services.personas import snapshot_identity

    importer, product, _, _ = registration
    config = {'persona_text': '# Analyst Persona\nBe precise.\n', 'persona_label': 'Analyst'}
    source = snapshot_identity(config)
    write_json(importer.root / f'resources/personas/{source}.json',
               {'id': source, 'name': 'Analyst', 'config': config})
    write_json(importer.root / 'publication/canvas.json', {'nodes': [
        {'id': 'analyst', 'type': 'persona', 'data': {'label': label, 'config': config,
            'factor_bindings': {'config': 'Persona'}}}], 'edges': []})
    write_json(importer.root / 'publication/settings.json', {'design_spec': {'factors': [
        {'name': 'Persona', 'levels': [config]}]}})
    importer.choices[f'persona:{source}'] = {'action': 'rename', 'name': 'Analyst Import'}
    await importer.personas()
    persona = next(row for row in product.added if isinstance(row, Persona))
    graph, settings = importer.definition()
    node = graph['nodes'][0]['data']
    assert persona.name == node['config']['persona_label'] == 'Analyst Import'
    assert node['config']['persona_ids'] == [str(persona.id)]
    assert node['config']['persona_text'] == config['persona_text']
    assert node['label'] == ('Analyst Import' if label in ('Analyst', None) else label)
    assert settings['design_spec']['factors'][0]['levels'][0]['persona_label'] == 'Analyst Import'


@pytest.mark.parametrize('field,value,label', [
    ('persona_description', 'Different description', 'Description'),
    ('persona_file', 'analyst.md', 'Source filename'),
])
async def test_persona_review_distinguishes_prompt_from_metadata(registration, field, value, label):
    from asaree.models.persona import Persona
    from asaree.services.personas import snapshot_identity

    importer, _, _, _ = registration
    config = {'persona_text': '# Analyst Persona\nBe precise.\n', 'persona_label': 'Analyst', field: value}
    source = snapshot_identity(config)
    write_json(importer.root / f'resources/personas/{source}.json',
               {'id': source, 'name': 'Analyst', 'config': config})
    (importer.root / 'dependencies.jsonl').write_text('')
    existing = Persona(id=uuid.uuid4(), name='Analyst', prompt=config['persona_text'],
                       owner_id=importer.job.owner_id)
    resource = package_conflicts.source_resources(importer.root, Limits())[0]
    candidate = await package_conflicts.inspect_candidate(resource, existing, importer.root, Limits())
    assert candidate['contents_match'] is True
    assert candidate['metadata_differences'] == [label]
    assert candidate['prompt_difference'] is None
    existing.prompt += 'Additional instruction.\n'
    changed = await package_conflicts.inspect_candidate(resource, existing, importer.root, Limits())
    assert changed['contents_match'] is False
    assert 'different characters or words' in changed['prompt_difference']
    assert changed['fingerprint'] != candidate['fingerprint']


async def test_reused_mcp_keeps_connection_state_and_binds_runtime_to_existing_id(registration, monkeypatch):
    from motoro.models.mcp_server import MCPServerConfig

    importer, product, resources, _ = registration
    source = str(uuid.uuid4())
    write_json(importer.root / f'requirements/mcp/{source}.json', {'id': source, 'name': 'Source MCP',
        'transport': 'stdio', 'required_tool_names': ['score']})
    (importer.root / 'dependencies.jsonl').write_text('')
    existing = MCPServerConfig(id=uuid.uuid4(), name='Source MCP', command='python -m trusted_server',
        owner_id=importer.job.owner_id, transport='stdio', config_revision=2,
        capabilities={'tools': [{'name': 'score'}]}, error_message='Existing diagnostic')
    await choose_existing(importer, product, resources, existing, monkeypatch, 'mcp', source)
    await importer.servers(resources)
    assert not resources.added and existing.error_message == 'Existing diagnostic'
    binding = next(row for row in product.added if row.kind == 'runtime_mcp')
    assert binding.local_id == existing.id
    assert importer.config('mcp_tool', {'server_id': source})['server_id'] == str(existing.id)


async def test_bundle_new_name_cannot_change_asset_paths(registration, monkeypatch):
    importer, product, resources, _ = registration
    source = knowledge_payload(importer.root, 'bundle', b'Knowledge')
    importer.choices[f'knowledge:{source}'] = {'action': 'rename', 'name': 'parent/child'}
    monkeypatch.setattr(package_conflicts, 'candidates', AsyncMock(return_value=[]))
    conflicts = await package_conflicts.review(product, resources, importer.job, importer.root, Limits(),
                                               importer.choices)
    assert len(conflicts) == 1 and 'single folder name' in conflicts[0]['message']
    with pytest.raises(RegistrationBatchError, match='single folder name'):
        await importer.servers(resources)
    assert not resources.added


async def test_review_retains_names_of_all_incoming_resources_for_pre_submit_checks(registration, monkeypatch):
    from asaree.services import package_imports

    importer, product, resources, _ = registration
    sources = [package_conflicts.Resource('skill', 'first', 'first-skill', {}),
               package_conflicts.Resource('persona', 'second', 'Persona', {})]
    read = AsyncMock(return_value=[])
    monkeypatch.setattr(package_conflicts, 'candidates', read)
    monkeypatch.setattr(package_conflicts, 'load_choices', AsyncMock(return_value={}))
    monkeypatch.setattr(package_conflicts, 'source_resources', lambda *args: sources)
    monkeypatch.setattr(package_imports, 'limits', Limits)

    @asynccontextmanager
    async def session(**kwargs):
        yield resources

    monkeypatch.setattr(package_imports, 'system_session', session)
    choices, conflicts, names = await package_imports.review_resources(product, importer.job, importer.root)
    assert choices == {} and conflicts == []
    assert [(record['kind'], record['name']) for record in names] == [('skill', 'first-skill'), ('persona', 'Persona')]
    assert not product.added and not resources.added
