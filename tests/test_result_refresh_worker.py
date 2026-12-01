"""Invalid derived refresh work must not poison the durable worker queue."""
import uuid
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.sql.dml import Delete

from asaree.services import result_rollups
from asaree.services.experiment_run_results import RunResultsProjectionError


@pytest.mark.parametrize('failure', ['design_does_not_belong_to_experiment_version', 'database unavailable'])
async def test_refresh_worker_retires_only_invalid_version_design_work(monkeypatch, failure):
    key = 'invalid-version-design'
    queued = MagicMock()
    queued.scalars.return_value = [key]
    db = AsyncMock()
    db.execute.return_value = queued
    db.scalar.side_effect = [True, uuid.uuid4()]
    db.get.return_value = SimpleNamespace(protocol_id=uuid.uuid4(), protocol_revision_id=uuid.uuid4(),
        design_revision_id=uuid.uuid4(), generation=3, processed_generation=0)

    @asynccontextmanager
    async def session():
        yield db

    monkeypatch.setattr(result_rollups, 'get_session', session)
    error = RunResultsProjectionError(failure) if failure.startswith('design_') else RuntimeError(failure)
    monkeypatch.setattr(result_rollups, 'resolve_result_scope', AsyncMock(side_effect=error))
    rebuild = AsyncMock()
    monkeypatch.setattr(result_rollups, 'rebuild_result_summary', rebuild)
    await result_rollups.refresh_result_summaries({})
    deletion = next((call.args[0] for call in db.execute.call_args_list if isinstance(call.args[0], Delete)), None)
    if failure.startswith('design_'):
        assert deletion is not None, 'Permanently invalid work should not be retried forever'
        assert deletion.compile().params == {'scope_key_1': key, 'generation_1': 3}
    else:
        assert deletion is None  # Transient outages retain their work for retry.
    rebuild.assert_not_awaited()
