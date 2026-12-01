"""Read packaged assets for both conflict review and native registration."""
from pathlib import Path
from typing import Any

from motoro.services.skill_service import MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, SkillFormatError

from asaree.services.package_validation import Limits, PackageError, document, payload_path, records


def knowledge_kind(root: Path, source: dict[str, Any], limits: Limits) -> str | None:
    if source.get('knowledge_kind') in {'bundle', 'document'}:
        return str(source['knowledge_kind'])
    from asaree.services.experiment_packages import node_variants

    graph = document(root / 'publication/canvas.json', limits)
    settings = document(root / 'publication/settings.json', limits)
    return next(('document' if node.get('type') == 'okf_document' else 'bundle'
        for node in graph.get('nodes', []) if node.get('type') in {'okf_bundle', 'okf_document'}
        for variant in node_variants(node, settings.get('design_spec'))
        if source['id'] in {((variant.get('data') or {}).get('config') or {}).get('bundle_id'),
                           ((variant.get('data') or {}).get('config') or {}).get('document_id')}), None)


def bundle_name(name: str) -> str:
    from asaree.services import okf_bundles

    folder, _ = okf_bundles.normalise_upload_paths([f'{name}/concept.md'])
    if folder != name:
        raise ValueError('Enter a single folder name for the incoming bundle.')
    return okf_bundles.slugify(folder)


def knowledge_files(root: Path) -> list[tuple[str, str]]:
    from asaree.services import okf_bundles

    paths = sorted(payload_path(root, path.relative_to(root).as_posix())
                   for path in root.rglob('*') if path.is_file())
    if len(paths) > okf_bundles.MAX_UPLOAD_FILES or sum(path.stat().st_size for path in paths) > (
        okf_bundles.MAX_UPLOAD_BYTES
    ):
        raise ValueError('Knowledge files exceed the normal upload count or size limit.')
    return [(path.relative_to(root).as_posix(), path.read_bytes().decode('utf-8')) for path in paths]


def skill_bundle(root: Path, dep: dict[str, Any], limits: Limits
                 ) -> tuple[list[tuple[str, bytes]], dict[str, dict[str, Any]]]:
    directory = dep['directory']
    entrypoint = payload_path(root, f'{directory}/SKILL.md')
    if entrypoint.stat().st_size > limits.document:
        raise SkillFormatError('Skill entrypoint exceeds resource limit')
    files = [('SKILL.md', entrypoint.read_bytes())]
    identifiers = {}
    total = 0
    for record in records(root / 'files.jsonl', limits):
        if not record['path'].startswith(directory + '/') or record['path'] == f'{directory}/SKILL.md':
            continue
        relative = record['path'][len(directory) + 1:]
        path = payload_path(root, record['path'])
        total += path.stat().st_size
        if len(files) > MAX_BUNDLE_FILES or total > MAX_BUNDLE_BYTES:
            raise SkillFormatError('Skill bundle exceeds the normal file count or size registration limit.')
        file_dep = next((entry for entry in records(root / 'dependencies.jsonl', limits)
            if entry.get('kind') == 'skill_file' and entry.get('file') == record['path']
            and entry.get('status') == 'included'), None)
        if file_dep is None:
            if document(root / 'manifest.json', limits)['schema_version'] >= 2:
                raise PackageError('Missing structured Skill file metadata')
            file_dep = {'id': record['source_id'], 'skill_id': dep['id'], 'file': record['path'],
                'relative_path': relative, 'source_encoding': 'legacy.unknown', 'source_position': 'legacy.unknown'}
        identifiers[relative] = file_dep
        files.append((relative, path.read_bytes()))
    return files, identifiers
