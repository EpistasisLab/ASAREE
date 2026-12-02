"""Review duplicate resources and persist explicit choices before reconstruction."""
from __future__ import annotations

import asyncio
import hashlib
import json
import uuid
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from motoro.models.mcp_server import MCPServerConfig
from motoro.models.skill import Skill
from motoro.services import skill_service
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.dataset import RegisteredDataset
from asaree.models.package_import import ImportedIdentity, PackageImport
from asaree.models.persona import Persona
from asaree.security.hashing import sha256_file
from asaree.services import okf_bundles, okf_documents
from asaree.services.import_visibility import active_identity, active_resources
from asaree.services.package_connections import automatic_match, compatible
from asaree.services.package_resources import bundle_name, knowledge_files, knowledge_kind, skill_bundle
from asaree.services.package_validation import Limits, document, payload_path, records


def fingerprint(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


def resource_fingerprint(row: Any, signature: Any) -> str:
    return fingerprint({'id': row.id, 'name': row.name, 'contents': signature})


def persona_signature(config: dict[str, Any]) -> dict[str, Any]:
    return {'prompt': config.get('persona_text') or '', 'description': config.get('persona_description'),
            'filename': config.get('persona_file')}


def persona_prompt_difference(incoming: str, existing: str) -> str | None:
    """Describe invisible differences without changing exact prompt equality."""
    if incoming == existing:
        return None
    if incoming.replace('\r\n', '\n').replace('\r', '\n') == existing.replace('\r\n', '\n').replace('\r', '\n'):
        return 'Prompt text differs only in line endings (for example, Windows versus Unix newlines).'
    if incoming.strip() == existing.strip():
        return 'Prompt text differs only in leading or trailing whitespace, such as a final newline.'
    if ' '.join(incoming.split()) == ' '.join(existing.split()):
        return 'Prompt text differs only in spacing or line breaks.'
    return 'Prompt text contains different characters or words.'


def reuses(choices: dict[str, dict[str, Any]] | None, kind: str, source: str) -> bool:
    kinds = ('mcp', 'knowledge') if kind == 'mcp' else (kind,)
    return any((choices or {}).get(f'{candidate}:{source}', {}).get('action') == 'reuse' for candidate in kinds)


@dataclass
class Resource:
    kind: str
    source_id: str
    name: str
    data: dict[str, Any]

    @property
    def key(self) -> str:
        return f'{self.kind}:{self.source_id}'


def namespace(resource: Resource, name: str) -> tuple[str, str]:
    kind = f'knowledge:{resource.data.get("knowledge_kind")}' if resource.kind == 'knowledge' else resource.kind
    if kind == 'knowledge:bundle':
        name = okf_bundles.slugify(name)
    return kind, name.lower() if resource.kind == 'skill' else name


def name_error(resource: Resource, name: str) -> str | None:
    if not name.strip():
        return 'Enter a new resource name.'
    try:
        if resource.kind == 'skill':
            skill_service.validate_skill_name(name)
        if resource.kind == 'knowledge' and resource.data.get('knowledge_kind') == 'bundle':
            bundle_name(name)
    except ValueError as exc:
        return str(exc)
    return None


def reserved_names(sources: list[Resource], choices: dict[str, dict[str, Any]]) -> Counter[tuple[str, str]]:
    return Counter(namespace(resource, choices.get(resource.key, {}).get('name') or resource.name)
                   for resource in sources if choices.get(resource.key, {}).get('action') != 'reuse')


async def rename_errors(db: AsyncSession, motoro: AsyncSession, job: PackageImport, sources: list[Resource],
                        choices: dict[str, dict[str, Any]], requested: set[str]) -> dict[str, str]:
    reserved = reserved_names(sources, choices)
    errors = {}
    for resource in sources:
        choice = choices.get(resource.key, {})
        if resource.key not in requested or choice.get('action') != 'rename':
            continue
        name = (choice.get('name') or '').strip()
        error = name_error(resource, name)
        if not error and reserved[namespace(resource, name)] > 1:
            error = 'Another incoming resource uses this name. Choose a different name.'
        if not error and await candidates(db, motoro, job, resource, name):
            error = 'A resource with this name already exists. Choose a different name or use the existing resource.'
        if error:
            errors[resource.key] = error
    return errors


def source_resources(root: Path, limits: Limits) -> list[Resource]:
    result: list[Resource] = []
    bindings = root / 'inputs/bindings.json'
    datasets: dict[str, Resource] = {}
    if bindings.is_file():
        for pin in document(bindings, limits).get('inputs', []):
            source = pin['dataset_id']
            if source not in datasets:
                metadata = root / f'inputs/datasets/{source}.json'
                data = document(metadata, limits) if metadata.exists() else pin
                resource = Resource('dataset', source, data.get('name') or pin.get('dataset_name')
                                    or 'Imported dataset', {'pins': []})
                datasets[source] = resource
                result.append(resource)
            datasets[source].data['pins'].append(pin)
    for file in sorted((root / 'resources/personas').glob('*.json')):
        data = document(file, limits)
        result.append(Resource('persona', data['id'], data['name'], {'path': file.relative_to(root).as_posix()}))
    knowledge: dict[str, dict[str, Any]] = {}
    for dep in records(root / 'dependencies.jsonl', limits):
        if dep.get('kind') == 'knowledge' and dep.get('status') == 'included':
            knowledge[dep['id']] = {key: dep.get(key) for key in ('id', 'directory', 'name', 'file_count')}
        if dep.get('kind') != 'skill' or dep.get('status') != 'included':
            continue
        metadata = root / f'resources/skill-metadata/{dep["id"]}.json'
        data = document(metadata, limits) if metadata.exists() else {}
        name = data.get('name')
        if not name:
            try:
                name = skill_service.parse_skill_markdown(
                    payload_path(root, f'{dep["directory"]}/SKILL.md').read_text()).name
            except (ValueError, OSError):
                name = dep['id']
        result.append(Resource('skill', dep['id'], name, {'directory': dep['directory']}))
    for file in sorted((root / 'requirements/mcp').glob('*.json')):
        requirement = document(file, limits)
        data = {key: requirement[key] for key in ('id', 'name', 'transport', 'knowledge_kind',
            'service_identity', 'required_tool_names', 'tool_names') if key in requirement}
        included = knowledge.get(data['id'])
        name = data['name']
        if included:
            data = {**data, 'included': included, 'knowledge_kind': knowledge_kind(root, data, limits)}
            name = included.get('name') or 'knowledge'
            if data.get('knowledge_kind') == 'document':
                try:
                    files = knowledge_files(payload_path(root, included['directory']))
                    concept = next(text for path, text in files
                        if '/' not in path and Path(path).stem not in {'index', 'log'})
                    name = okf_documents.parse_document(concept)[0]['title']
                except (ValueError, OSError, StopIteration):
                    name = data['name']
        result.append(Resource('knowledge' if included else 'mcp', data['id'], name, data))
    return result


async def load_choices(db: AsyncSession, job: PackageImport) -> dict[str, dict[str, Any]]:
    rows = (await db.scalars(select(ImportedIdentity).where(
        ImportedIdentity.import_id == job.id, ImportedIdentity.kind == 'resource_choice'))).all()
    return {row.source_id: row.provenance for row in rows}


def knowledge_directory(resource_kind: str | None, row: Any) -> Path:
    raw = okf_bundles.bundle_path_from_command(row.command)
    if not raw:
        raise ValueError('The existing knowledge location is unavailable.')
    path = Path(raw).resolve()
    allowed = [okf_documents.owner_root(row.owner_id)] if resource_kind == 'document' else [
        okf_bundles.owner_upload_root(row.owner_id), okf_bundles.bundle_root()]
    if not any(path.is_relative_to(root.resolve()) for root in allowed):
        raise ValueError('The existing knowledge location is outside its permitted storage.')
    return path


async def candidate_rows(db: AsyncSession, query: Any, model: Any, lock: bool,
                         identifier: uuid.UUID | None) -> list[Any]:
    query = query.execution_options(populate_existing=True)
    if identifier is not None:
        query = query.where(model.id == identifier)
    if lock:
        query = query.with_for_update(read=True, of=model)
    return list((await db.scalars(query)).unique().all())


async def candidates(db: AsyncSession, motoro: AsyncSession, job: PackageImport,
                     resource: Resource, name: str, *, lock: bool = False,
                     identifier: uuid.UUID | None = None) -> list[Any]:
    if resource.kind == 'dataset':
        return await candidate_rows(db, select(RegisteredDataset).where(
            RegisteredDataset.owner_id == job.owner_id, RegisteredDataset.name == name,
            active_identity(RegisteredDataset.id)), RegisteredDataset, lock, identifier)
    if resource.kind == 'persona':
        return await candidate_rows(db, select(Persona).where(Persona.owner_id == job.owner_id,
            Persona.name == name, active_identity(Persona.id)), Persona, lock, identifier)
    if resource.kind == 'skill':
        rows = await candidate_rows(motoro, select(Skill).where(Skill.owner_id == job.owner_id,
            Skill.deleted_at.is_(None), func.lower(Skill.name) == name.lower()), Skill, lock, identifier)
        return await active_resources(rows, db=db)
    query = select(MCPServerConfig).where(
        (MCPServerConfig.owner_id == job.owner_id) | MCPServerConfig.is_system.is_(True))
    if resource.kind == 'mcp':
        query = query.where(MCPServerConfig.name == name)
    servers = await candidate_rows(motoro, query, MCPServerConfig, lock, identifier)
    available = [server for server in await active_resources(servers, db=db)
        if not (server.error_message or '').startswith('Import staging:')]
    if resource.kind == 'mcp':
        return available
    matched = []
    for server in available:
        if server.owner_id != job.owner_id:
            continue
        if resource.data.get('knowledge_kind') == 'document':
            if not okf_documents.is_document_server(server):
                continue
            try:
                knowledge_directory('document', server)
                file = okf_documents.concept_file_for(server)
                title = okf_documents.parse_document(file.read_text())[0]['title'] if file else None
            except (ValueError, OSError):
                title = None
            if title == name:
                matched.append(server)
        elif okf_bundles.is_bundle_server(server):
            raw = okf_bundles.bundle_path_from_command(server.command)
            if raw and Path(raw).name == okf_bundles.slugify(name):
                matched.append(server)
    return matched


def dataset_signature(dataset: RegisteredDataset) -> dict[str, Any]:
    def artifact(value: Any) -> str | None:
        if value is None or value.status != 'ready' or value.dataset_id != dataset.id:
            return None
        actual = sha256_file(Path(value.path))
        return actual if actual == value.sha256 else None

    split = dataset.current_split
    raw = artifact(dataset.raw_artifact)
    return {'raw': raw if raw == dataset.raw_sha256 else None, 'target': dataset.target_column or '',
        'description': dataset.description, 'dictionary_json': dataset.dictionary_json,
        'split_id': str(split.id) if split else None,
        'split_source': split.source_sha256 if split else None,
        'train': artifact(split.train_artifact) if split else None,
        'test': artifact(split.test_artifact) if split else None}


def dataset_reuse_reason(resource: Resource, signature: dict[str, Any]) -> str | None:
    for pin in resource.data['pins']:
        if not signature['raw'] or signature['raw'] != pin.get('raw_sha256'):
            return 'The original dataset data differs or is unavailable.'
        if signature['target'] != (pin.get('target_column') or ''):
            return 'The dataset target column differs.'
        if pin.get('mode') == 'per_row':
            continue
        if not pin.get('split_id'):
            if signature['split_id']:
                return 'The existing dataset selects a split; the package selects the original data.'
        elif (signature['split_source'] != pin.get('raw_sha256')
              or not signature['train'] or not signature['test']
              or signature['train'] != (pin.get('train_artifact') or {}).get('sha256')
              or signature['test'] != (pin.get('test_artifact') or {}).get('sha256')):
            return 'The pinned train/test split differs or is unavailable.'
    return None


def knowledge_signature(files: list[tuple[str, str]], kind: str | None) -> list[tuple[str, str]]:
    # A document's storage filename is derived from its title during normal
    # registration, whereas older exports used concept.md.
    return sorted(('concept.md' if kind == 'document' and '/' not in path
                   and Path(path).stem not in {'index', 'log'} else path, text) for path, text in files)


def skill_signature(description: str, body: str, frontmatter: Any, files: Any) -> dict[str, Any]:
    return {'description': description, 'body': body, 'frontmatter': frontmatter,
            'files': sorted(files)}


def incoming_signature(resource: Resource, root: Path, limits: Limits) -> Any:
    if resource.kind == 'skill':
        bundle = skill_service.parse_skill_bundle(skill_bundle(root, resource.data, limits)[0])
        return skill_signature(bundle.skill.description, bundle.skill.body, bundle.skill.frontmatter, bundle.files)
    if resource.kind == 'persona':
        config = document(payload_path(root, resource.data['path']), limits)['config']
        return persona_signature(config)
    if resource.kind == 'knowledge':
        return knowledge_signature(knowledge_files(payload_path(root, resource.data['included']['directory'])),
                                   resource.data.get('knowledge_kind'))
    return None


def existing_signature(resource: Resource, row: Any) -> Any:
    if resource.kind == 'skill':
        return skill_signature(row.description, row.body, row.frontmatter,
            [(file.path, file.content, file.encoding) for file in row.files])
    if resource.kind == 'persona':
        return {'prompt': row.prompt, 'description': row.description, 'filename': row.source_filename}
    if resource.kind == 'dataset':
        return dataset_signature(row)
    if resource.kind == 'knowledge':
        return knowledge_signature(knowledge_files(knowledge_directory(resource.data.get('knowledge_kind'), row)),
                                   resource.data.get('knowledge_kind'))
    return {'transport': row.transport, 'command': row.command, 'url': row.url,
            'revision': row.config_revision, 'capabilities': row.capabilities}


async def inspect_candidate(resource: Resource, row: Any, root: Path, limits: Limits) -> dict[str, Any]:
    reason = None
    signature = None
    matches = None
    metadata_differences = []
    prompt_difference = None
    try:
        signature = await asyncio.to_thread(existing_signature, resource, row)
        if resource.kind == 'dataset':
            reason = dataset_reuse_reason(resource, signature)
            matches = reason is None and all(
                pin.get(field) == signature.get(field) for pin in resource.data['pins']
                for field in ('description', 'dictionary_json'))
        elif resource.kind == 'mcp':
            if not compatible(resource.data, row):
                reason = 'This connection does not provide the required service and tools.'
    except (ValueError, OSError):
        reason = 'Resource contents could not be verified.'
    if reason is None and resource.kind not in {'mcp', 'dataset'}:
        try:
            incoming = await asyncio.to_thread(incoming_signature, resource, root, limits)
            if resource.kind == 'persona' and signature is not None:
                matches = incoming['prompt'] == signature['prompt']
                prompt_difference = persona_prompt_difference(incoming['prompt'], signature['prompt'])
                metadata_differences = [label for field, label in (
                    ('description', 'Description'), ('filename', 'Source filename'))
                    if (incoming.get(field) or '') != (signature.get(field) or '')]
            else:
                matches = fingerprint(incoming) == fingerprint(signature)
        except (ValueError, OSError):
            pass  # The user can choose a valid existing resource even if the incoming asset is invalid.
    return {'id': str(row.id), 'name': resource.name if resource.kind == 'knowledge' else row.name,
            'contents_match': matches, 'metadata_differences': metadata_differences, 'reuse_reason': reason,
            'prompt_difference': prompt_difference,
            'fingerprint': resource_fingerprint(row, signature)}


async def resolve_reuse(db: AsyncSession, motoro: AsyncSession, job: PackageImport,
                        resource: Resource, choice: dict[str, Any], root: Path, limits: Limits) -> Any:
    # Candidates enforce the same ownership and visibility boundary as review.
    rows = await candidates(db, motoro, job, resource, resource.name, lock=True,
                            identifier=uuid.UUID(choice['destination_id']))
    row = next((row for row in rows if str(row.id) == choice.get('destination_id')), None)
    if row is None:
        raise ValueError('The selected existing resource is no longer available. Review the conflict again.')
    current = await inspect_candidate(resource, row, root, limits)
    if current['reuse_reason']:
        raise ValueError(current['reuse_reason'])
    if current['fingerprint'] != choice.get('fingerprint'):
        raise ValueError('The selected existing resource changed. Review the conflict again.')
    return row


async def review(db: AsyncSession, motoro: AsyncSession, job: PackageImport, root: Path,
                 limits: Limits, choices: dict[str, dict[str, Any]], *,
                 sources: list[Resource] | None = None) -> list[dict[str, Any]]:
    conflicts = []
    if sources is None:
        sources = await asyncio.to_thread(source_resources, root, limits)
    reserved = reserved_names(sources, choices)
    for resource in sources:
        choice = choices.get(resource.key, {})
        name = choice.get('name') if choice.get('action') == 'rename' else resource.name
        name = name or resource.name
        rows = await candidates(db, motoro, job, resource, name)
        reason = None
        if choice.get('action') == 'reuse':
            try:
                await resolve_reuse(db, motoro, job, resource, choice, root, limits)
                continue
            except ValueError as exc:
                reason = str(exc)
        if resource.kind == 'mcp' and resource.data.get('service_identity') and not choice:
            authorized = (await motoro.scalars(select(MCPServerConfig).where(
                (MCPServerConfig.owner_id == job.owner_id) | MCPServerConfig.is_system.is_(True)))).all()
            if automatic_match(resource.data, list(authorized)):
                continue
        if choice.get('action') == 'rename':
            reason = name_error(resource, name)
        if reserved[namespace(resource, name)] > 1:
            reason = 'Another incoming resource uses this name. Choose a different name.'
        if not rows and reason is None:
            continue
        if name != resource.name:
            # Reuse targets always correspond to the source name, even when a proposed new name collides.
            rows = await candidates(db, motoro, job, resource, resource.name)
        options = [await inspect_candidate(resource, row, root, limits) for row in rows]
        conflicts.append({'key': resource.key, 'kind': resource.kind, 'source_id': resource.source_id,
            'name': resource.name, 'proposed_name': name,
            'resource': resource.data,
            'message': reason or 'A resource with this name already exists.',
            'candidates': options})
    return conflicts
