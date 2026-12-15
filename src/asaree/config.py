"""ASAREE's settings — and the one instance that also configures Motoro.

Subclasses :class:`CoreSettings` per its own documented contract (see
``examples/settings.py`` in Motoro): pick a prefix, add product fields,
call :func:`motoro.config.configure` before anything reads a setting.

Two databases, one Postgres server, deliberately not the same field:
``database_url`` (inherited from ``CoreSettings``) is core's own connection —
Motoro's engine reads it for its own schema, and ASAREE's code never
touches it directly. ``product_database_url`` is ASAREE's own tables, on the
same server, in a separate database (``asaree``, alongside core's
``motoro``) so nothing shares a schema and nothing needs a
cross-database join.
"""

from __future__ import annotations

from pathlib import Path
from uuid import UUID

from motoro import CoreSettings
from pydantic import Field, model_validator
from pydantic_settings import SettingsConfigDict


class AsareeSettings(CoreSettings):
    """ASAREE's settings. Installed via ``motoro.config.configure()``."""

    model_config = SettingsConfigDict(env_prefix="ASAREE_", env_file=".env", extra="ignore")

    # ASAREE's own product database — distinct from the inherited
    # `database_url`, which this same instance also carries and which
    # Motoro reads for its own schema.
    product_database_url: str = "postgresql+asyncpg://agentic:agentic@localhost:5453/asaree"
    # Set to the immutable backend image digest in each hosted deployment slot.
    # Local installs use the installed ASAREE version and their existing queues.
    execution_release: str | None = Field(default=None, pattern=r"^sha256:[a-f0-9]{64}$")
    execution_image: str | None = None

    # Minimal auth. A real secret is required outside development — no
    # fallback silently accepted in production, see get_settings(). Also the
    # JWT signing secret for browser sessions (services/auth_service.py) —
    # one secret, not a second field, since both are "the thing that must
    # never leak or a caller can forge identity."
    auth_secret_key: str = "dev-only-not-for-production"
    access_token_expiry_seconds: int = 3600  # 1 hour
    refresh_token_expiry_seconds: int = 60 * 60 * 24 * 7  # 7 days

    # The frontend's own origin(s), comma-separated (same convention as
    # Motoro's mcp_allowed_env_vars — a plain str, split at the point of
    # use) — no wildcard: the refresh cookie needs allow_credentials, which
    # browsers refuse to combine with "*". Defaults to the Vite dev server.
    cors_allowed_origins: str = "http://localhost:5173"

    # MCP OAuth uses an exact, server-reachable callback URI. Keep it explicit
    # rather than deriving it from a request Host header, which is unreliable
    # behind reverse proxies and unsafe as OAuth client metadata.
    mcp_oauth_callback_url: str = "http://localhost:8000/api/mcp-servers/oauth/callback"
    # Where the callback sends the browser after Motoro has consumed the code.
    # The small frontend route reports the result to the opener and closes.
    frontend_url: str = "http://localhost:5173"
    # Optional HTTPS Client ID Metadata Document (CIMD). When absent, Motoro
    # falls back to dynamic client registration where the provider supports it.
    mcp_oauth_client_metadata_url: str | None = None

    # Shared managed storage, extending the source/split artifact contract.
    # Nonempty per-directory overrides win over the root (including legacy
    # overrides). Resolve once and pass absolute paths to MCP children.
    data_root: str = "./data"
    dataset_storage_dir: str = ""
    dataset_workspace_dir: str = ""
    result_export_dir: str = ""
    backup_dir: str = ""
    scratch_dir: str = ""
    package_import_max_compressed: int = Field(default=1024**3, gt=0)
    package_import_max_expanded: int = Field(default=8 * 1024**3, gt=0)
    package_import_max_members: int = Field(default=100000, gt=0)
    package_import_max_document: int = Field(default=16 * 1024**2, gt=0)

    # The one directory a user may browse and register OKF bundles under
    # (GET /okf/browse, POST /okf/bundles -- services/okf_bundles.py). Every
    # path is jailed inside this root, so it is the whole reach of that API
    # and of the per-bundle MCP servers it spawns.
    #
    # "~" (the home directory of whoever runs the server process) is the
    # default because the case this exists for is a researcher running ASAREE
    # on their own machine: there, the server's filesystem IS their
    # filesystem, so their bundle is already reachable and typing a path is
    # enough. Narrow it on any deployment where that isn't true -- under
    # compose the API/worker containers see only their own mounts, so this
    # points at the bundle mount instead (see compose.yml). A bundle on a
    # laptop with the server somewhere else is out of reach either way, and
    # deliberately so: nothing here tunnels to a client machine.
    okf_bundle_root: str = "~"

    # Operator-approved exact external bundle roots per application owner.
    # Registration/browse access is not authority to download a whole external
    # tree. No implicit subtree grants; managed owner uploads need no entry.
    knowledge_export_grants: dict[UUID, list[Path]] = Field(default_factory=dict)

    # Where UPLOADED single-concept OKF documents are stored (POST
    # /okf/documents -- services/okf_documents.py). Deliberately NOT inside
    # okf_bundle_root: that root is the jail for paths a user *picks*, and
    # these are storage ASAREE owns and creates on the user's behalf, the same
    # way dataset_storage_dir is. Keeping them apart also means an uploaded
    # document never shows up as a stray folder in the bundle browser.
    okf_document_dir: str = ""

    # Where UPLOADED bundles are stored (POST /okf/bundles/upload) -- a whole
    # folder the user picked in their BROWSER, which the server has no path to
    # and so must be given a copy of. Same reasoning as okf_document_dir for
    # keeping it out of okf_bundle_root, and separate from it only so the two
    # kinds of upload stay tellable apart on disk.
    okf_bundle_upload_dir: str = ""

    # Encrypts per-user LLM provider API keys at rest (user_llm_settings).
    # Deliberately ASAREE's own — core's services.encryption is explicitly a
    # single server-side secret with no user in the picture at all, the
    # opposite of what per-user credential storage needs.
    encryption_key: str = "dev-only-not-for-production"

    # Ceiling on how long the worker lets a single run's execute_run() call
    # run before it force-fails it (asaree.worker.tasks.execute_run_task) —
    # the fallback when the run's own agent has no max_run_duration_seconds
    # set. Generous by design: this is a backstop, not the primary control:
    # 24h to comfortably clear the spinal-fusion notebook's own AGENT_MAX_
    # DURATION. An agent's max_run_duration_seconds should stay under this,
    # since the arq worker's own job_timeout is set from this same value.
    worker_job_timeout_seconds: int = 60 * 60 * 24

    # How long a RUNNING run may go without a heartbeat (AgentRun.
    # last_heartbeat_at, written every phase of every iteration by the
    # orchestrator) before asaree.worker.tasks.check_stale_runs treats its
    # worker as dead and force-fails it. Generous relative to the heartbeat
    # cadence (per-phase, so at most a few LLM calls apart) — a slow provider
    # response should never trip this on a run that is actually still alive.
    run_heartbeat_stale_seconds: int = 300

    # Same idea for a ProtocolRun still sitting at "pending" — but it can't
    # reuse the value above. A run that was cancelled before its first status
    # write never leaves "pending", and so is indistinguishable from one that
    # is legitimately queued behind the worker's max_jobs waiting its turn.
    # Since a single protocol run can occupy a slot for hours, the cutoff has
    # to clear a realistic backlog: failing runs that were only ever waiting
    # would be worse than the stranded rows this reaps. A pending run that is
    # genuinely dead is normally closed out by execute_protocol_run_task's own
    # cancellation handler within seconds; this is only the backstop for when
    # that couldn't run (hard kill, lost DB connection).
    protocol_run_pending_stale_seconds: int = 60 * 60 * 12

    # How many jobs one arq worker process runs at once (asaree.worker.
    # settings.WorkerSettings.max_jobs). Each job is a whole agent loop with
    # its own MCP subprocesses and LLM calls, and "Run all cells" enqueues one
    # per cell in a single click, so this is what actually bounds the burst.
    # 4 rather than arq's default 10: the ceiling that matters in practice is
    # the LLM provider's rate limit, not this box's CPU, and a job that waits
    # its turn in the queue costs nothing while a rate-limited one burns
    # retries. Raise it if runs sit queued while the provider has headroom.
    worker_max_concurrent_jobs: int = 4

    # Post-run metric producers are independent work. Bound their fan-out per
    # attempt and enforce one administrative deadline uniformly; measurement
    # plans cannot weaken or extend either limit.
    metric_producer_max_concurrency: int = Field(default=4, ge=1)
    metric_producer_timeout_seconds: float = Field(default=30, gt=0)

    @model_validator(mode="after")
    def resolve_storage(self) -> AsareeSettings:
        from asaree_workspace_core.storage import NAMESPACES, storage_roots

        values = {field: getattr(self, field) for field, _ in NAMESPACES.values()}
        roots = storage_roots({**values, "data_root": self.data_root})
        for namespace, (field, _) in NAMESPACES.items():
            object.__setattr__(self, field, str(roots[namespace]))
        return self


_instance: AsareeSettings | None = None


def get_settings() -> AsareeSettings:
    """Return the process-wide settings, constructing them on first use."""
    global _instance
    if _instance is None:
        _instance = AsareeSettings()
        configure_storage_environment(_instance)
    return _instance


def configure_storage_environment(settings: AsareeSettings) -> None:
    """Pass only nonsecret, absolute storage configuration to MCP children."""
    import os

    from asaree_workspace_core.storage import NAMESPACES

    allowed = {name.strip() for name in settings.mcp_allowed_env_vars.split(",") if name.strip()}
    for field in ["data_root", *(field for field, _ in NAMESPACES.values())]:
        name = f"ASAREE_{field.upper()}"
        os.environ[name] = str(Path(getattr(settings, field)).expanduser().resolve())
        allowed.add(name)
    settings.mcp_allowed_env_vars = ",".join(sorted(allowed))
