"""Dedicated result maintenance/command worker, isolated from LLM execution slots.

arq asaree.worker.result_settings.ResultWorkerSettings
"""

from collections.abc import Awaitable, Callable
from typing import Any

from arq.connections import RedisSettings
from arq.cron import cron
from motoro.config import configure

from asaree.config import get_settings
from asaree.services.execution_releases import active_release_lock, release_queue
from asaree.services.package_imports import execute_package_import, relay_imports
from asaree.services.result_exports import execute_result_export, relay_exports
from asaree.services.result_jobs import drain_result_commands
from asaree.services.result_rollups import refresh_result_summaries
from asaree.services.result_usage import capture_result_usage
from asaree.services.row_schema_reads import prepare_row_schemas
from asaree.worker.settings import on_shutdown


async def startup(_ctx: dict[str, Any]) -> None:
    configure(get_settings())


def maintenance(task: Callable[[dict[str, Any]], Awaitable[None]], seconds: set[int]):
    async def run(ctx: dict[str, Any]) -> None:
        async with active_release_lock() as accepting:
            if accepting:
                await task(ctx)

    return cron(run, name=release_queue(task.__name__), second=seconds)


class ResultWorkerSettings:
    functions = [execute_result_export, execute_package_import]
    cron_jobs = [
        cron(drain_result_commands, name=release_queue("drain_result_commands"), second=set(range(60))),
        maintenance(prepare_row_schemas, set(range(60))),
        maintenance(capture_result_usage, set(range(0, 60, 5))),
        maintenance(refresh_result_summaries, set(range(0, 60, 5))),
        maintenance(relay_exports, set(range(0, 60, 5))),
        maintenance(relay_imports, set(range(0, 60, 5))),
    ]
    redis_settings = RedisSettings.from_dsn(get_settings().redis_url)
    queue_name = release_queue("arq:results")
    health_check_interval = 5
    on_startup = startup
    on_shutdown = on_shutdown
    max_jobs = 6
    max_tries = 1
    job_timeout = 3600
    keep_result = 0
