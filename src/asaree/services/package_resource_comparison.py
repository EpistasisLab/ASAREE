"""Read-only resource comparisons using native signatures and retained ZIP evidence."""
from __future__ import annotations

import base64
import hashlib
import io
from pathlib import Path
from typing import Any

import pandas as pd
from motoro.services import skill_service

from asaree.services import okf_bundles, package_source
from asaree.services import package_conflicts as conflicts
from asaree.services.experiment_packages import credential_file
from asaree.services.package_connections import compatible, service_identity
from asaree.services.package_persona_comparison import comparison as text_comparison
from asaree.services.package_validation import Limits, member_path
from asaree.services.row_schema_reads import schema_columns

CSV_PREVIEW_BYTES = 16 * 1024**2
CSV_SAMPLE_ROWS = 1000


def field(label: str, existing: Any, incoming: Any, *, known: bool = True) -> dict[str, Any]:
    return {'label': label, 'existing': existing, 'incoming': incoming,
            'match': conflicts.fingerprint(existing) == conflicts.fingerprint(incoming) if known else None}


def archive_files(identifier: Any, prefix: str, *, maximum: int, count: int) -> dict[str, bytes]:
    prefix = member_path(prefix) + '/'
    names = package_source.members(identifier, prefix)
    if len(names) > count:
        raise ValueError('Too many packaged files for comparison.')
    result = {}
    remaining = maximum
    for name in names:
        relative = member_path(name[len(prefix):])
        if credential_file(relative):
            continue
        raw = package_source.read_bytes(identifier, name, remaining)
        remaining -= len(raw)
        result[relative] = raw
    return result


def resource_files(job: Any, resource: conflicts.Resource, row: Any, signature: Any,
                   limits: Limits) -> tuple[dict[str, bytes], dict[str, bytes], list[dict[str, Any]]]:
    if resource.kind == 'skill':
        incoming = archive_files(job.id, resource.data['directory'],
            maximum=skill_service.MAX_BUNDLE_BYTES + limits.document, count=skill_service.MAX_BUNDLE_FILES + 1)
        existing = {'SKILL.md': skill_service.render_skill_md(row).encode()}
        existing.update({member_path(file.path): base64.b64decode(file.content, validate=True)
            if file.encoding == 'base64' else file.content.encode() for file in row.files
            if not credential_file(file.path)})
        # The same native parser used for registration supplies semantic metadata.
        parsed = skill_service.parse_skill_bundle(incoming.items())
        metadata = [field('Description', row.description, parsed.skill.description),
                    field('Frontmatter', row.frontmatter, parsed.skill.frontmatter),
                    field('File encodings', {file.path: file.encoding for file in row.files
                        if not credential_file(file.path)}, {path: encoding for path, _, encoding in parsed.files})]
        return existing, incoming, metadata
    incoming_raw = archive_files(job.id, resource.data['included']['directory'],
        maximum=okf_bundles.MAX_UPLOAD_BYTES, count=okf_bundles.MAX_UPLOAD_FILES)
    normalized = conflicts.knowledge_signature([(path, raw.decode('utf-8'))
        for path, raw in incoming_raw.items()], resource.data.get('knowledge_kind'))
    incoming = {path: text.encode() for path, text in normalized}
    existing = {path: text.encode() for path, text in signature if not credential_file(path)}
    if len(incoming) != len(normalized):
        raise ValueError('Knowledge files cannot be mapped to unique comparison paths.')
    return existing, incoming, [field('Knowledge type', resource.data.get('knowledge_kind'),
                                      resource.data.get('knowledge_kind'))]


def file_description(raw: bytes | None) -> dict[str, Any] | None:
    if raw is None:
        return None
    try:
        raw.decode('utf-8')
        text = b'\x00' not in raw
    except UnicodeDecodeError:
        text = False
    return {'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest(), 'text': text}


def compare_files(existing: dict[str, bytes], incoming: dict[str, bytes], path: str | None
                  ) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    files = []
    for name in sorted(existing.keys() | incoming.keys()):
        old, new = existing.get(name), incoming.get(name)
        before, after = file_description(old), file_description(new)
        status = 'added' if old is None else 'removed' if new is None else 'equal' if old == new else 'changed'
        files.append({'path': name, 'status': status, 'existing': before, 'incoming': after,
                      'can_diff': all(value is None or value['text'] for value in (before, after))})
    selected = next((entry for entry in files if entry['path'] == path), None)
    if path is not None and (selected is None or not selected['can_diff']):
        raise ValueError('Choose a text file listed in this comparison.')
    text = None
    if selected and path is not None:
        text = text_comparison({'name': path, 'prompt': existing.get(path, b'').decode('utf-8')},
                               {'name': path, 'prompt': incoming.get(path, b'').decode('utf-8')})
    return files, text


def csv_summary(raw: bytes, complete: bool) -> dict[str, Any]:
    try:
        frame = pd.read_csv(io.BytesIO(raw), nrows=None if complete else CSV_SAMPLE_ROWS)
        return {'columns': frame.columns.tolist(), 'types': {str(name): str(dtype)
                for name, dtype in frame.dtypes.items()}, 'rows': len(frame) if complete else None,
                'sampled': not complete}
    except (ValueError, UnicodeError, pd.errors.ParserError):
        return {'columns': None, 'types': None, 'rows': None, 'sampled': True}


def dataset_fields(job: Any, resource: conflicts.Resource, row: Any, signature: dict[str, Any], limits: Limits
                    ) -> tuple[list[dict[str, Any]], list[str]]:
    notices = ['Dataset comparison shows schema and pinned-input summaries, not individual CSV rows.']
    pins = resource.data['pins']
    dependency = next((dep for dep in package_source.records(job.id, 'dependencies.jsonl', limits)
        if dep.get('kind') == 'dataset_file' and dep.get('dataset_id') == resource.source_id
        and dep.get('role') == 'raw_artifact' and dep.get('status') == 'included'), None)
    incoming = csv_summary(*package_source.preview(job.id, dependency['file'], CSV_PREVIEW_BYTES)) if dependency else {}
    existing: dict[str, Any] = {}
    if signature['raw'] and row.raw_path:
        with Path(row.raw_path).open('rb') as source:
            raw = source.read(CSV_PREVIEW_BYTES + 1)
        existing = csv_summary(raw[:CSV_PREVIEW_BYTES], len(raw) <= CSV_PREVIEW_BYTES)
    cached = row.row_schema or {}
    if signature['raw'] and cached.get('ready') and cached.get('raw_sha256') == signature['raw']:
        existing.update(rows=cached.get('row_count'), columns=schema_columns(cached))
    if existing.get('sampled') or incoming.get('sampled'):
        notices.append('Large or unreadable CSV: some schema details may be unavailable; types may be sampled '
                       f'from the first {CSV_SAMPLE_ROWS} rows. Unavailable row counts are not treated as matches.')
    fields = [field(label, existing.get(key), incoming.get(key),
                    known=existing.get(key) is not None and incoming.get(key) is not None)
              for label, key in [('Columns', 'columns'), ('Column types', 'types'), ('Row count', 'rows')]]
    for index, pin in enumerate(pins, start=1):
        prefix = f'Input {index}: ' if len(pins) > 1 else ''
        fields.extend([
            field(prefix + 'Original data SHA-256', signature['raw'], pin.get('raw_sha256'),
                  known=bool(signature['raw'] and pin.get('raw_sha256'))),
            field(prefix + 'Target column', signature['target'], pin.get('target_column') or ''),
            field(prefix + 'Description', row.description, pin.get('description')),
            field(prefix + 'Data dictionary', row.dictionary_json, pin.get('dictionary_json')),
        ])
        if pin.get('mode') == 'per_row':
            notices.append(prefix + 'Per-row input uses the original data; the current default split is not used.')
            continue
        fields.append(field(prefix + 'Split selection',
                            'Train/test split' if signature['split_id'] else 'Original data',
                            'Train/test split' if pin.get('split_id') else 'Original data'))
        for role in ('train', 'test'):
            required = (pin.get(f'{role}_artifact') or {}).get('sha256')
            fields.append(field(prefix + f'{role.title()} SHA-256', signature[role], required,
                                known=(not pin.get('split_id') and not signature['split_id'])
                                or bool(signature[role] and required)))
        if pin.get('split_id'):
            fields.append(field(prefix + 'Split source SHA-256', signature['split_source'], pin.get('raw_sha256'),
                                known=bool(signature['split_source'])))
    return fields, notices


def mcp_fields(resource: conflicts.Resource, row: Any) -> list[dict[str, Any]]:
    required = sorted(set(resource.data.get('required_tool_names', resource.data.get('tool_names')) or []))
    provided = sorted({tool['name'] for tool in (row.capabilities or {}).get('tools', [])
                       if isinstance(tool, dict) and isinstance(tool.get('name'), str)})
    return [field('Transport', row.transport, resource.data.get('transport'),
                  known=resource.data.get('transport') is not None),
            field('Service identity', service_identity(row), resource.data.get('service_identity'),
                  known=resource.data.get('service_identity') is not None),
            field('Required tools', [name for name in required if name in provided], required),
            field('Missing required tools', sorted(set(required) - set(provided)), []),
            field('Available tools', provided, None, known=False),
            field('Connection configured', bool(row.command or row.url), None, known=False),
            field('Compatible with requirements', compatible(resource.data, row), True),
            field('Credentials and connection details', None, None, known=False)]


def build(job: Any, resource: conflicts.Resource, row: Any, signature: Any, limits: Limits,
          path: str | None = None) -> dict[str, Any]:
    files: list[dict[str, Any]] = []
    fields: list[dict[str, Any]] = []
    text = None
    notices: list[str] = []
    if resource.kind in {'skill', 'knowledge'}:
        existing, incoming, fields = resource_files(job, resource, row, signature, limits)
        files, text = compare_files(existing, incoming, path)
        notices = ['Credential-like files are excluded. Binary files show byte sizes and SHA-256 checksums.']
    elif resource.kind == 'dataset':
        if path is not None:
            raise ValueError('Dataset comparison does not expose CSV rows.')
        fields, notices = dataset_fields(job, resource, row, signature, limits)
    elif resource.kind == 'mcp':
        if path is not None:
            raise ValueError('Connection comparison has no packaged text files.')
        fields = mcp_fields(resource, row)
        notices = ['ZIP packages omit connection details and credentials. This is a requirements comparison, '
                   'not a complete connection-content comparison.']
    else:
        raise ValueError('This resource does not have a comparison viewer.')
    return {'kind': resource.kind, 'name': resource.name, 'fields': fields, 'files': files,
            'text': text, 'selected_path': path, 'notices': notices}
