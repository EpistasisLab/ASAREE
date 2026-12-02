"""Real cross-database crash/retry and cancel/cleanup boundaries; CI PostgreSQL."""
import hashlib
import os
import shutil
import threading
import uuid
import zipfile
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from motoro.models.mcp_server import MCPServerConfig
from motoro.models.skill import Skill, SkillFile
from package_import_helpers import storage_settings
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from asaree.api import package_imports as api
from asaree.models.dataset import RegisteredDataset
from asaree.models.experiment import ResearchExperiment
from asaree.models.package_import import ImportedIdentity, PackageImport
from asaree.models.user import User
from asaree.services import import_visibility
from asaree.services import package_imports as imports
from asaree.services.experiment_packages import PackageWriter
from asaree.services.experiments import get_experiment
from asaree.services.package_reconstruction import Reconstruction, identity
from asaree.services.package_validation import Limits, digest, inspect


@pytest_asyncio.fixture
async def import_databases():
    urls = [os.environ.get('ASAREE_RESULTS_TEST_DATABASE_URL'), os.environ.get('ASAREE_DATABASE_URL')]
    if not all(urls):
        pytest.skip('Existing ASAREE and Motoro PostgreSQL required')
    engines, factories, schemas = [], [], []
    try:
        for number, url in enumerate(urls):
            schema = 'package_lifecycle_' + uuid.uuid4().hex
            engine = create_async_engine(url, connect_args={'server_settings': {
                'search_path': schema, 'lock_timeout': '5s', 'statement_timeout': '30s',
            }})
            engines.append(engine)
            schemas.append(schema)
            async with engine.begin() as conn:
                await conn.execute(text(f'CREATE SCHEMA "{schema}"'))
                def migrate(connection, number=number):
                    if number == 0:
                        scripts = ScriptDirectory(str(Path(__file__).parents[1] / 'src/asaree/migrations'))
                        with Operations.context(MigrationContext.configure(connection)):
                            for revision in reversed(list(scripts.walk_revisions())):
                                revision.module.upgrade()
                    else:
                        Skill.metadata.create_all(connection, tables=[Skill.__table__, SkillFile.__table__,
                                                                      MCPServerConfig.__table__])
                await conn.run_sync(migrate)
            factories.append(async_sessionmaker(engine, expire_on_commit=False))
        yield factories
    finally:
        for engine, schema in zip(engines, schemas, strict=True):
            async with engine.begin() as conn:
                await conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
            await engine.dispose()


def write_archive(job, root, *, version=2, skill_name='retained-skill'):
    root.mkdir(parents=True)
    stage = root / 'writer'
    stage.mkdir()
    skill_id = str(uuid.uuid4())
    writer = PackageWriter(imports.archive_path(job.id), stage)
    writer.json('publication/canvas.json', {'nodes': [
        {'id': 'skill', 'type': 'skill', 'data': {'config': {'skill_id': skill_id}}}], 'edges': []})
    writer.json('publication/settings.json', {'design_spec': {'factors': []}})
    writer.json('experiment-metadata.json', {'name': 'Interrupted import'})
    if version >= 2:
        writer.json(f'resources/skill-metadata/{skill_id}.json', {
            'id': skill_id, 'name': skill_name, 'description': 'Source discovery', 'body': 'Never execute',
            'frontmatter': {}, 'source_filename': None})
    raw = stage / 'skill.md'
    raw.write_text(f'---\nname: {skill_name}\ndescription: Source discovery\n---\nNever execute')
    writer.add(raw, f'resources/skills/{skill_id}/SKILL.md', identity=skill_id, provenance='captured_at_download')
    resource_id = str(uuid.uuid4())
    raw.write_bytes(b'\x00\xffnot JSON\r\n')
    resource_path = f'resources/skills/{skill_id}/references/SKILL.md'
    writer.add(raw, resource_path, identity=resource_id, provenance='captured_at_download')
    if version >= 2:
        writer.dependency(resource_id, 'skill_file', 'captured_at_download', skill_id=skill_id,
                          file=resource_path, relative_path='references/SKILL.md', encoding='base64', position=9)
    writer.dependency(skill_id, 'skill', 'captured_at_download', directory=f'resources/skills/{skill_id}')
    writer.finish({'format': 'asaree.experiment-package', 'schema_version': version,
                   'experiment_id': str(uuid.uuid4()), 'protocol_id': str(uuid.uuid4()),
                   'publication': {'id': str(uuid.uuid4()), 'version': 9}, 'results_included': False})


async def test_durable_crash_retry_cancel_cleanup_and_ownership(import_databases, tmp_path, monkeypatch):
    product, resources = import_databases
    settings = storage_settings(tmp_path / 'storage')
    monkeypatch.setattr('asaree.config.get_settings', lambda: settings)
    monkeypatch.setattr('asaree.services.managed_storage.get_settings', lambda: settings)

    @asynccontextmanager
    async def product_session():
        async with product() as db:
            try:
                yield db
                await db.commit()
            except BaseException:
                await db.rollback()
                raise

    class WorkerKilled(BaseException):
        pass

    resource_commits = 0
    kill_after_resource_commit = None

    @asynccontextmanager
    async def resource_session(**kwargs):
        nonlocal resource_commits
        async with resources.begin() as db:
            yield db
        if kwargs.get('reason') == 'review owned resource conflicts without registration':
            return
        resource_commits += 1
        if resource_commits == kill_after_resource_commit:
            raise WorkerKilled()

    monkeypatch.setattr(imports, 'get_session', product_session)
    monkeypatch.setattr(imports, 'system_session', resource_session)
    monkeypatch.setattr(import_visibility, 'get_session', product_session)
    async with product.begin() as db:
        owner = User(email='importer@example.test', hashed_password='test', display_name='Importer')
        foreign = User(email='foreign@example.test', hashed_password='test', display_name='Foreign')
        db.add_all([owner, foreign])
    async with product.begin() as db:
        job = PackageImport(id=uuid.uuid4(), owner_id=owner.id, request_key='request-one',
            status='validating', preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(days=1))
        db.add(job)
    write_archive(job, imports.directory(job.id))
    await imports.execute_package_import({}, str(job.id))
    async with product.begin() as db:
        checked = await db.get(PackageImport, job.id)
        assert checked.status == 'queued'
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 0
        with pytest.raises(Exception) as denied:
            await api.get(job.id, db, foreign)
        assert denied.value.status_code == 404
    kill_after_resource_commit = resource_commits + 1
    with pytest.raises(WorkerKilled):
        await imports.execute_package_import({}, str(job.id))
    async with product.begin() as db:
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 0
        assert (await db.get(PackageImport, job.id)).status == 'queued'
    async with resources.begin() as db:
        assert await db.scalar(select(func.count()).select_from(Skill)) == 1
    kill_after_resource_commit = None
    await imports.execute_package_import({}, str(job.id))
    await imports.execute_package_import({}, str(job.id))
    async with product.begin() as db:
        done = await db.get(PackageImport, job.id)
        assert done.status == 'completed', done.error
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 1
        assert await db.scalar(select(func.count()).select_from(ImportedIdentity).where(
            ImportedIdentity.kind == 'skill')) == 1
    assert not imports.directory(job.id).exists()
    assert imports.archive_path(job.id).is_file()
    async with resources.begin() as db:
        assert await db.scalar(select(func.count()).select_from(Skill)) == 1
    # Reimporting the same skill pauses for an explicit reuse/new-name decision.
    async with product.begin() as db:
        collision = PackageImport(id=uuid.uuid4(), owner_id=owner.id, request_key='same-bytes-new-request',
            status='validating', preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(days=1))
        db.add(collision)
    imports.directory(collision.id).mkdir(parents=True)
    shutil.copyfile(imports.archive_path(job.id), imports.archive_path(collision.id))
    await imports.execute_package_import({}, str(collision.id))
    await imports.execute_package_import({}, str(collision.id))
    async with product.begin() as db:
        rejected = await db.get(PackageImport, collision.id)
        assert rejected.status == 'review_required'
        conflict = rejected.preflight['conflicts'][0]
        candidate = conflict['candidates'][0]
        assert conflict['name'] == 'retained-skill' and candidate['contents_match'] is True
        assert rejected.experiment_id is None
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 1
        await api.resolve_resources(collision.id, api.ResourceChoices(choices=[api.ResourceChoice(
            kind='skill', source_id=conflict['source_id'], action='reuse',
            destination_id=uuid.UUID(candidate['id']), fingerprint=candidate['fingerprint'])]), db, owner)
    async with resources.begin() as db:
        existing = await db.get(Skill, uuid.UUID(candidate['id']))
        assert await import_visibility.active_resources([existing]) == [existing]
        assert await import_visibility.resource_active(existing.id)
    await imports.execute_package_import({}, str(collision.id))
    kill_after_resource_commit = resource_commits + 2
    with pytest.raises(WorkerKilled):
        await imports.execute_package_import({}, str(collision.id))
    kill_after_resource_commit = None
    from asaree.services import skill_references

    @asynccontextmanager
    async def readable_resources(**kwargs):
        async with resources.begin() as db:
            yield db

    monkeypatch.setattr(skill_references, 'system_session', readable_resources)
    async with product.begin() as db:
        staged_reuse = await db.get(PackageImport, collision.id)
        assert staged_reuse.status == 'activating'
        await skill_references._validate_ids(db, owner.id, {uuid.UUID(candidate['id'])})
    await imports.execute_package_import({}, str(collision.id))
    async with product.begin() as db:
        reused = await db.get(PackageImport, collision.id)
        assert reused.status == 'completed', reused.error
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 2
        mapping = await db.get(ImportedIdentity, (collision.id, 'skill', conflict['source_id']))
        assert str(mapping.local_id) == candidate['id'] and mapping.provenance['reused'] is True
    async with resources.begin() as db:
        assert await db.scalar(select(func.count()).select_from(Skill)) == 1
        assert (await db.get(Skill, mapping.local_id)).deleted_at is None
    # A different skill can be imported, including recovery after visibility activation.
    async with product.begin() as db:
        repeated = PackageImport(id=uuid.uuid4(), owner_id=owner.id, request_key='different-skill',
            status='validating', preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(days=1))
        db.add(repeated)
    write_archive(repeated, imports.directory(repeated.id), skill_name='another-skill')
    await imports.execute_package_import({}, str(repeated.id))
    kill_after_resource_commit = resource_commits + 2
    with pytest.raises(WorkerKilled):
        await imports.execute_package_import({}, str(repeated.id))
    async with product.begin() as db:
        interrupted = await db.get(PackageImport, repeated.id)
        assert interrupted.status == 'activating'
        assert await get_experiment(db, interrupted.experiment_id) is None
        local_skill_id = await db.scalar(select(ImportedIdentity.local_id).where(
            ImportedIdentity.import_id == repeated.id, ImportedIdentity.kind == 'skill'))
    async with resources.begin() as db:
        hidden = await db.get(Skill, local_skill_id)
        assert await import_visibility.active_resources([hidden]) == []
    kill_after_resource_commit = None
    await imports.execute_package_import({}, str(repeated.id))
    async with product.begin() as db:
        repeated_done = await db.get(PackageImport, repeated.id)
        original_done = await db.get(PackageImport, job.id)
        assert repeated_done.status == 'completed'
        assert repeated_done.experiment_id != original_done.experiment_id
        assert repeated_done.sha256 != original_done.sha256
    async with product.begin() as db:
        cancelled = PackageImport(id=uuid.uuid4(), owner_id=owner.id, request_key='request-two',
            status='validating', preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(days=1))
        db.add(cancelled)
    write_archive(cancelled, imports.directory(cancelled.id), skill_name='cancelled-skill')
    await imports.execute_package_import({}, str(cancelled.id))
    original_checkpoint = imports.checkpoint

    async def cancel_at_activation(identifier, phase, **progress):
        if phase == 'activating':
            async with product.begin() as db:
                await api.cancel(identifier, db, owner)
        await original_checkpoint(identifier, phase, **progress)

    monkeypatch.setattr(imports, 'checkpoint', cancel_at_activation)
    await imports.execute_package_import({}, str(cancelled.id))
    async with product.begin() as db:
        assert (await db.get(PackageImport, cancelled.id)).status == 'cancelled'
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 3
    await imports.relay_imports({})
    assert not imports.directory(cancelled.id).exists()
    async with resources.begin() as db:
        assert await db.scalar(select(func.count()).select_from(Skill)) == 2


async def test_activation_name_race_returns_to_review_and_accepts_a_new_name(
    import_databases, tmp_path, monkeypatch,
):
    product, resources = import_databases
    settings = storage_settings(tmp_path / 'storage')
    monkeypatch.setattr('asaree.config.get_settings', lambda: settings)
    monkeypatch.setattr('asaree.services.managed_storage.get_settings', lambda: settings)

    @asynccontextmanager
    async def product_session():
        async with product() as db:
            try:
                yield db
                await db.commit()
            except BaseException:
                await db.rollback()
                raise

    @asynccontextmanager
    async def resource_session(**kwargs):
        async with resources.begin() as db:
            yield db

    monkeypatch.setattr(imports, 'get_session', product_session)
    monkeypatch.setattr(imports, 'system_session', resource_session)
    async with product.begin() as db:
        owner = User(email='race@example.test', hashed_password='test', display_name='Importer')
        db.add(owner)
    async with product.begin() as db:
        job = PackageImport(id=uuid.uuid4(), owner_id=owner.id, request_key='name-race',
            status='validating', preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(days=1))
        db.add(job)
    write_archive(job, imports.directory(job.id), skill_name='racing-skill')
    activate = imports.activate_resources
    inserted = False
    competing_id = uuid.uuid4()

    async def create_competing_registration(current, choices=None):
        nonlocal inserted
        if not inserted:
            inserted = True
            async with resources.begin() as db:
                db.add(Skill(id=competing_id, owner_id=owner.id, name='racing-skill',
                    description='Concurrent registration', body='Keep this resource'))
        await activate(current, choices)

    monkeypatch.setattr(imports, 'activate_resources', create_competing_registration)
    await imports.execute_package_import({}, str(job.id))
    await imports.execute_package_import({}, str(job.id))
    async with product.begin() as db:
        review = await db.get(PackageImport, job.id)
        assert review.status == 'review_required', review.error
        assert review.experiment_id is None
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 0
        conflict = review.preflight['conflicts'][0]
        assert conflict['candidates'][0]['id'] == str(competing_id)
        await api.resolve_resources(job.id, api.ResourceChoices(choices=[api.ResourceChoice(kind='skill',
            source_id=conflict['source_id'], action='rename', name='racing-skill-imported')]), db, owner)
    async with resources.begin() as db:
        assert await db.scalar(select(func.count()).select_from(Skill)) == 1
    await imports.execute_package_import({}, str(job.id))
    await imports.execute_package_import({}, str(job.id))
    async with product.begin() as db:
        done = await db.get(PackageImport, job.id)
        assert done.status == 'completed', done.error
        assert await db.scalar(select(func.count()).select_from(ResearchExperiment)) == 1
    async with resources.begin() as db:
        assert set((await db.scalars(select(Skill.name))).all()) == {'racing-skill', 'racing-skill-imported'}
        competing = await db.get(Skill, competing_id)
        assert competing.body == 'Keep this resource' and competing.deleted_at is None


def registration_failures_package(tmp_path):
    from test_package_import_validation import package

    skills = [(str(uuid.uuid4()), name) for name in [
        *[f'invalid-skill-{index:02}' for index in range(25)], 'new-skill-one', 'new-skill-two']]
    datasets = [(str(uuid.uuid4()), name, target) for name, target in (
        ('Valid dataset', 'y'), ('Invalid dataset', 'missing'))]
    knowledge = [(str(uuid.uuid4()), name, content) for name, content in (
        ('Valid knowledge', '---\ntitle: Normal imported document\n---\nKnowledge'),
        ('Invalid knowledge', 'Missing frontmatter'))]

    def populate(writer):
        raw = writer.staging / 'resource'
        for source, name in skills:
            writer.json(f'resources/skill-metadata/{source}.json', {'id': source, 'name': name})
            raw.write_text('Missing frontmatter' if name.startswith('invalid-skill-') else
                           f'---\nname: {name}\ndescription: Import me\n---\nInstructions')
            writer.add(raw, f'resources/skills/{source}/SKILL.md', identity=source, provenance='captured_at_download')
            writer.dependency(source, 'skill', 'captured_at_download', directory=f'resources/skills/{source}')
        pins = []
        for source, name, target in datasets:
            artifact = str(uuid.uuid4())
            raw.write_bytes(b'x,y\n1,0\n2,1\n')
            checksum = hashlib.sha256(raw.read_bytes()).hexdigest()
            file = f'inputs/{artifact}.csv'
            writer.add(raw, file, identity=artifact, provenance='publication_pinned')
            writer.dependency(artifact, 'dataset_file', 'publication_pinned', file=file,
                dataset_id=source, role='raw_artifact')
            pins.append({'dataset_id': source, 'dataset_name': name, 'mode': 'whole_dataset',
                'target_column': target, 'raw_sha256': checksum, 'split_id': None,
                'raw_artifact': {'id': artifact, 'sha256': checksum}})
        writer.json('inputs/bindings.json', {'schema_version': 1, 'inputs': pins, 'bindings': []})
        for source, name, content in knowledge:
            writer.json(f'requirements/mcp/{source}.json', {'id': source, 'name': name,
                'transport': 'stdio', 'knowledge_kind': 'document'})
            raw.write_text(content)
            directory = f'resources/knowledge/{source}'
            writer.add(raw, f'{directory}/concept.md', identity=source, provenance='captured_at_download')
            writer.dependency(source, 'knowledge', 'captured_at_download', directory=directory, file_count=1)
            writer.dependency(source, 'mcp', 'external_requirement')

    build = tmp_path / 'build'
    build.mkdir()
    graph = {'nodes': [
        *[{'id': source, 'type': 'skill', 'data': {'config': {'skill_id': source}}} for source, _ in skills],
        *[{'id': source, 'type': 'dataset', 'data': {'config': {'dataset_id': source}}}
          for source, _, _ in datasets],
        *[{'id': source, 'type': 'okf_document', 'data': {'config': {'document_id': source}}}
          for source, _, _ in knowledge],
    ], 'edges': []}
    return package(build, graph=graph, modify=populate)


async def test_all_registration_failures_are_reported_and_successful_resources_are_rolled_back(
    import_databases, tmp_path, monkeypatch,
):
    product, resources = import_databases
    preserved = []
    for field in ('dataset_storage_dir', 'okf_document_dir'):
        existing = tmp_path / 'existing' / field
        existing.mkdir(parents=True)
        marker = existing / 'keep.txt'
        marker.write_text('Existing resource')
        preserved.append(marker)
        monkeypatch.setenv(f'ASAREE_{field.upper()}', str(existing))
    settings = storage_settings(tmp_path / 'storage')
    for module in ('asaree.config', 'asaree.services.datasets', 'asaree.services.managed_storage',
                   'asaree.services.okf_bundles', 'asaree.services.okf_documents'):
        monkeypatch.setattr(f'{module}.get_settings', lambda: settings)

    @asynccontextmanager
    async def product_session():
        async with product.begin() as db:
            yield db

    @asynccontextmanager
    async def resource_session(**kwargs):
        async with resources.begin() as db:
            yield db

    monkeypatch.setattr(imports, 'get_session', product_session)
    monkeypatch.setattr(imports, 'system_session', resource_session)
    async with product.begin() as db:
        owner = User(email='batch@example.test', hashed_password='test', display_name='Importer')
        db.add(owner)
    names = [f'taken-{index:02}' for index in range(24)]
    async with resources.begin() as db:
        db.add_all([Skill(name=name, owner_id=owner.id, description='Existing', body='Keep me') for name in names])
    async with product.begin() as db:
        job = PackageImport(id=uuid.uuid4(), owner_id=owner.id, request_key='batch-errors',
            status='validating', preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(days=1))
        db.add(job)
    archive = registration_failures_package(tmp_path)
    shutil.copyfile(archive, imports.archive_path(job.id))
    await imports.execute_package_import({}, str(job.id))
    async with product.begin() as db:
        checked = await db.get(PackageImport, job.id)
        assert checked.status == 'queued', checked.error
    await imports.execute_package_import({}, str(job.id))
    async with product.begin() as db:
        failed = await db.get(PackageImport, job.id)
        assert failed.status == 'failed'
        assert failed.error.startswith('Could not import 27 resources:'), failed.error
        assert len(failed.error) > 2000  # Every error survives persistence, beyond the old single-error limit.
        assert all(f'"{name}"' in failed.error for name in [
            *[f'invalid-skill-{index:02}' for index in range(25)], 'Invalid dataset', 'Invalid knowledge'])
        assert failed.experiment_id is None
        for model in (ResearchExperiment, RegisteredDataset, ImportedIdentity):
            assert await db.scalar(select(func.count()).select_from(model)) == 0
    async with resources.begin() as db:
        assert await db.scalar(select(func.count()).select_from(Skill)) == len(names)
        assert await db.scalar(select(func.count()).select_from(MCPServerConfig)) == 0
    for root in (settings.dataset_storage_dir, settings.okf_document_dir):
        remaining = [str(path) for path in Path(root).rglob('*') if path.is_file()]
        assert not remaining, remaining
    assert all(marker.read_text() == 'Existing resource' for marker in preserved)


async def test_expiry_isolates_malformed_upload_and_compensation_failure_from_pending_import(
    import_databases, tmp_path, monkeypatch,
):
    product, resources = import_databases
    settings = storage_settings(tmp_path / 'storage')
    monkeypatch.setattr('asaree.config.get_settings', lambda: settings)
    monkeypatch.setattr('asaree.services.managed_storage.get_settings', lambda: settings)

    @asynccontextmanager
    async def product_session():
        async with product.begin() as db:
            yield db

    @asynccontextmanager
    async def resource_session(**kwargs):
        async with resources.begin() as db:
            yield db

    monkeypatch.setattr(imports, 'get_session', product_session)
    monkeypatch.setattr(imports, 'system_session', resource_session)
    async with product.begin() as db:
        owner = User(email='relay@example.test', hashed_password='test', display_name='Importer')
        db.add(owner)
    jobs = []
    async with product.begin() as db:
        for key in ('malformed', 'compensation-fails', 'staged-cancelled', 'pending-valid'):
            job = PackageImport(id=uuid.uuid4(), owner_id=owner.id, request_key=key,
                status='validating', preflight={}, progress={}, expires_at=datetime.now(UTC) + timedelta(days=1))
            jobs.append(job)
            db.add(job)
    bad, failing, staged, pending = jobs
    root = imports.directory(bad.id)
    root.mkdir(parents=True)
    with zipfile.ZipFile(imports.archive_path(bad.id), 'w') as output:
        for name, data in [('manifest.json', b'{}'), ('dependencies.jsonl', b'{not-json\n')]:
            output.writestr(name, data)
    await imports.execute_package_import({}, str(bad.id))
    assert (root / 'payload/dependencies.jsonl').is_file()
    staged_ids = []
    staged_experiments = {}
    for job in (failing, staged):
        job_root = imports.directory(job.id)
        write_archive(job, job_root)
        preflight = inspect(imports.archive_path(job.id), job_root / 'payload', Limits(), threading.Event())
        source_skill = next((job_root / 'payload/resources/skills').iterdir()).name
        local_id = identity(job, 'skill', source_skill)
        staged_ids.append(local_id)
        async with product.begin() as db:
            current = await db.get(PackageImport, job.id)
            current.preflight = preflight
            current.sha256 = digest(imports.archive_path(job.id))
            async with resources.begin() as motoro:
                reconstruction = Reconstruction(db, current, job_root / 'payload', Limits())
                current.experiment_id = await reconstruction.activate(motoro)
            staged_experiments[job.id] = current.experiment_id
            current.status = 'cancelled'
    write_archive(pending, imports.directory(pending.id))
    async with product.begin() as db:
        current = await db.get(PackageImport, bad.id)
        assert current.status == 'failed'
        current.expires_at = datetime.now(UTC) - timedelta(seconds=1)

    original_remove = imports.remove_staged_product
    async def interrupted_compensation(db, job):
        await original_remove(db, job)
        if job.id == failing.id:
            raise RuntimeError('Disposable compensation failure')
    monkeypatch.setattr(imports, 'remove_staged_product', interrupted_compensation)
    from asaree.worker import enqueue
    async def run_enqueued(function, job_id, **kwargs):
        await imports.execute_package_import({}, job_id)
    pool = SimpleNamespace(enqueue_job=AsyncMock(side_effect=run_enqueued))
    monkeypatch.setattr(enqueue, '_get_pool', AsyncMock(return_value=pool))
    await imports.relay_imports({})
    async with product.begin() as db:
        assert (await db.get(PackageImport, bad.id)).status == 'expired'
        assert (await db.get(PackageImport, staged.id)).status == 'expired'
        retained = await db.get(PackageImport, failing.id)
        assert retained.status == 'cancelled'
        assert retained.progress['phase'] == 'compensation_required'
        assert retained.experiment_id == staged_experiments[failing.id]
        assert await db.get(ResearchExperiment, retained.experiment_id) is not None
        assert await db.get(ResearchExperiment, staged_experiments[staged.id]) is None
        assert (await db.get(PackageImport, pending.id)).status == 'queued'
    assert not root.exists()
    assert not imports.directory(staged.id).exists()
    assert imports.directory(failing.id).exists()
    pool.enqueue_job.assert_awaited_once()
    async with resources.begin() as db:
        assert all([await db.get(Skill, identifier) is None for identifier in staged_ids])
    # A failure rolls back only its product transaction; cleanup remains retryable.
    monkeypatch.setattr(imports, 'remove_staged_product', original_remove)
    await imports.relay_imports({})
    async with product.begin() as db:
        assert (await db.get(PackageImport, failing.id)).status == 'expired'
        assert await db.get(ResearchExperiment, staged_experiments[failing.id]) is None
    assert not imports.directory(failing.id).exists()
