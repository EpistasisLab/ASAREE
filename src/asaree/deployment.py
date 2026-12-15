"""Operator commands for a release-aware Compose deployment."""

import argparse
import asyncio
import json

from arq import create_pool
from arq.connections import RedisSettings
from arq.constants import health_check_key_suffix
from sqlalchemy import func, select, text

from asaree.config import get_settings
from asaree.models.database import get_session
from asaree.models.protocol_revision import ProtocolRevision
from asaree.models.protocol_run import ProtocolRun
from asaree.models.result_job import ResultJob
from asaree.services.execution_releases import installed_execution_manifest, release_queue


async def manage(command: str, previous: str | None) -> dict:
    settings = get_settings()
    release = settings.execution_release
    if release is None:
        raise ValueError("Run this command inside a hosted slot with ASAREE_EXECUTION_RELEASE set.")
    redis = await create_pool(RedisSettings.from_dsn(settings.redis_url))
    try:
        async with get_session() as db:
            state = (await db.execute(text(
                "SELECT active_release, draining_release FROM execution_deployment WHERE id = 1 FOR UPDATE"
            ))).one()
            queues = (release_queue(), release_queue("arq:results"))
            workers_ready = all(await redis.mget(*(queue + health_check_key_suffix for queue in queues)))
            planning = await db.scalar(
                select(func.count()).select_from(ResultJob)
                .join(ProtocolRevision, ResultJob.protocol_revision_id == ProtocolRevision.id)
                .where(ResultJob.kind == "plan", ResultJob.status == "queued",
                       ProtocolRevision.execution_release == release)
            )
            attempts = await db.scalar(
                select(func.count()).select_from(ProtocolRun)
                .join(ProtocolRevision, ProtocolRun.protocol_revision_id == ProtocolRevision.id)
                .where(ProtocolRun.status.in_(("pending", "running", "finalizing")),
                       ProtocolRevision.execution_release == release)
            )
            queued = 0
            for queue in queues:
                async for job, _ in redis.zscan_iter(queue):
                    if job.startswith((b"run:", b"protocol-run:", b"stats:", b"result-export:", b"package-import:")):
                        queued += 1
            if command == "activate" and state.active_release != release:
                if state.active_release != previous or state.draining_release is not None:
                    raise ValueError("Active release changed or another release is still draining.")
                if not workers_ready:
                    raise ValueError("Both candidate workers must be healthy before activation.")
                if not settings.execution_image or not settings.execution_image.endswith(f"@{release}"):
                    raise ValueError("Run activation from the candidate worker with its digest-qualified image.")
                if previous is None:
                    legacy_batches = await db.scalar(select(ResultJob.id).where(
                        ResultJob.kind == "plan", ResultJob.status == "queued",
                    ).limit(1))
                    legacy_attempts = await db.scalar(select(ProtocolRun.id).where(
                        ProtocolRun.status.in_(("pending", "running", "finalizing")),
                    ).limit(1))
                    if (legacy_batches or legacy_attempts
                            or await redis.zcard("arq:queue") or await redis.zcard("arq:results")):
                        raise ValueError("Finish existing work and stop local workers before enabling hosted mode.")
                await db.execute(text(
                    "INSERT INTO execution_release_artifacts (release, manifest) "
                    "VALUES (:release, CAST(:manifest AS jsonb)) "
                    "ON CONFLICT (release) DO NOTHING"
                ), {"release": release, "manifest": json.dumps(installed_execution_manifest())})
                await db.execute(text(
                    "UPDATE execution_deployment "
                    "SET active_release = :release, draining_release = :previous WHERE id = 1"
                ), {"release": release, "previous": previous})
            elif command == "retire":
                if state.draining_release != release:
                    raise ValueError("This slot is not the draining release.")
                if planning or attempts or queued:
                    raise ValueError(
                        f"Release still in use: {planning} batches, {attempts} attempts, {queued} queue jobs."
                    )
                await db.execute(text("UPDATE execution_deployment SET draining_release = NULL WHERE id = 1"))
            return {
                "release": release,
                "active_release": release if command == "activate" else state.active_release,
                "draining_release": (
                    None if command == "retire" else previous
                    if command == "activate" and state.active_release != release else state.draining_release
                ),
                "workers_ready": workers_ready,
                "planning_batches": planning,
                "active_attempts": attempts,
                "queued_jobs": queued,
            }
    finally:
        await redis.aclose()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("status", "activate", "retire"))
    parser.add_argument("--previous", help="Expected active digest. Omit only for initial activation.")
    args = parser.parse_args()
    try:
        print(json.dumps(asyncio.run(manage(args.command, args.previous)), indent=2))
    except ValueError as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
