# Hosted deployment with Docker Compose

The hosted setup uses blue and green release slots behind an HTTPS reverse
proxy. Both slots share PostgreSQL, Redis, and a managed data directory. The
ordinary `docker compose up -d --build` starts the single-slot stack.

- [Fresh hosted install](#fresh-hosted-install)
- [Move an existing Compose installation to hosted mode](#move-an-existing-compose-installation-to-hosted-mode)
- [Upgrade the execution release](#upgrade-the-execution-release)
- [Test the cutover with an experiment](#test-the-cutover-with-an-experiment)

## Prepare the images and host

Use a Docker host with Compose v2 and access to the image registry. The build
commands use Docker Buildx and `jq`. Use a separate checkout of the approved
release so an existing installation can keep its original checkout and
settings. From the new repository root, build for the architecture of the
server. Set the repositories and tag below to values you control, and
authenticate the build machine for registry pushes and the server for pulls.
If release images are already available, record their registry digests and
skip the builds.

```sh
runtime_repo=registry.example.org/team/asaree
frontend_repo=registry.example.org/team/asaree-frontend
release_tag=vX.Y.Z
build_meta=$(mktemp -d)

docker buildx build --target runtime --build-context gitdir=./.git \
  --tag "$runtime_repo:$release_tag" --push \
  --metadata-file "$build_meta/runtime.json" .
docker buildx build -f frontend/Dockerfile --target hosted \
  --tag "$frontend_repo:$release_tag" --push \
  --metadata-file "$build_meta/frontend.json" .

runtime_digest=$(jq -er '."containerimage.digest"' "$build_meta/runtime.json")
frontend_digest=$(jq -er '."containerimage.digest"' "$build_meta/frontend.json")
printf 'ASAREE_RUNTIME_REPOSITORY=%s\nASAREE_EXECUTION_RELEASE=%s\nASAREE_FRONTEND_IMAGE=%s@%s\n' \
  "$runtime_repo" "$runtime_digest" "$frontend_repo" "$frontend_digest"
```

The backend build uses the Git checkout metadata to set the package version.
If the Motoro source requires credentials, pass
`--secret id=gh_token,env=GH_TOKEN` to the backend build. Use the registry
manifest digests printed above in the slot files. [Docker Buildx reference](https://docs.docker.com/reference/cli/docker/buildx/build/)

Create the following files on the server. The examples use
`/etc/asaree` outside the checkout, writable by the operator and private to
that account. Replace the example host and every placeholder before starting
the stack. Generate fresh secrets with
`python3 -c 'import secrets; print(secrets.token_urlsafe(32))'`. For a migration,
carry forward the existing `ASAREE_ENCRYPTION_KEY` so stored credentials
remain decryptable. Set a new auth secret for the cutover so users sign in
again against the new Redis instance. Save both secrets with your private backups.

`/etc/asaree/state.env`

```dotenv
ASAREE_POSTGRES_USER=agentic
ASAREE_POSTGRES_PASSWORD=REPLACE_WITH_STRONG_PASSWORD
```

`/etc/asaree/runtime.env`

```dotenv
ASAREE_DATABASE_URL=postgresql+asyncpg://agentic:URL_ENCODED_PASSWORD@postgres:5432/motoro
ASAREE_PRODUCT_DATABASE_URL=postgresql+asyncpg://agentic:URL_ENCODED_PASSWORD@postgres:5432/asaree
ASAREE_REDIS_URL=redis://redis:6379/0
ASAREE_AUTH_SECRET_KEY=REPLACE_WITH_AUTH_SECRET
ASAREE_ENCRYPTION_KEY=REPLACE_WITH_ENCRYPTION_KEY
ASAREE_FRONTEND_URL=https://asaree.example.org
ASAREE_CORS_ALLOWED_ORIGINS=https://asaree.example.org
ASAREE_MCP_OAUTH_CALLBACK_URL=https://asaree.example.org/api/mcp-servers/oauth/callback
ASAREE_OKF_BUNDLE_ROOT=/app/data/external-bundles
```

Use the same PostgreSQL password in both files, URL-encoded in the two URLs.
Keep provider and MCP settings needed by the existing installation. If you
used additional mounts or custom storage paths, make them available at the
same container paths in both slots.

`/etc/asaree/blue.env`

```dotenv
ASAREE_HOSTED_SLOT=blue
ASAREE_SLOT_PORT=8081
ASAREE_RUNTIME_REPOSITORY=registry.example.org/team/asaree
ASAREE_EXECUTION_RELEASE=sha256:REPLACE_WITH_RUNTIME_DIGEST_HEX
ASAREE_FRONTEND_IMAGE=registry.example.org/team/asaree-frontend@sha256:REPLACE_WITH_FRONTEND_DIGEST_HEX
ASAREE_HOSTED_RUNTIME_FILE=/etc/asaree/runtime.env
ASAREE_HOSTED_DATA=/srv/asaree/data
ASAREE_HOSTED_BACKUPS=/srv/asaree/backups
```

For new directories on a Linux host without user-namespace remapping, run
`sudo install -d -m 0750 -o 1000 -g 1000 /srv/asaree/data /srv/asaree/backups`.
The hosted containers use UID and GID 1000. For green, copy the slot settings, set
`ASAREE_HOSTED_SLOT=green` and `ASAREE_SLOT_PORT=8082`, and save them as
`/etc/asaree/green.env`. Both slots use the same runtime file and data paths.
Omit `ASAREE_API_IMAGE` for an execution upgrade so the API uses the same
backend image as its workers.

From the hosted checkout, define these commands in your operator shell:

```sh
state() { docker compose --env-file /etc/asaree/state.env -f compose.hosted-state.yml "$@"; }
blue() { docker compose --env-file /etc/asaree/blue.env -p asaree-blue -f compose.hosted.yml "$@"; }
green() { docker compose --env-file /etc/asaree/green.env -p asaree-green -f compose.hosted.yml "$@"; }
```

## Fresh hosted install

1. [Prepare the images and host](#prepare-the-images-and-host).
2. Start PostgreSQL and Redis.

   ```sh
   state up -d --wait postgres redis
   ```

3. [Start and activate the first slot](#start-and-activate-the-first-slot).
4. [Connect the public HTTPS proxy](#connect-the-public-https-proxy). At the
   public URL, register an account, sign in, and configure a model connection.
   Publish a disposable experiment version and run one test on blue.

## Move an existing Compose installation to hosted mode

This is a one-time maintenance window for an installation started with
`docker compose up -d --build`. The hosted state project creates its own
volumes. The procedure below copies both databases and managed files from the
standard single-slot setup so the original installation is available for
rollback. For a customized PostgreSQL deployment, use its actual database
names and accounts and restore any roles or grants it depends on.

1. [Prepare the images and host](#prepare-the-images-and-host) while the old
   stack is still serving. Use fresh hosted volumes and an empty hosted data
   directory. Prepare the HTTPS proxy change without applying it yet. Record
   the original proxy target and container images.
2. Schedule the window and close intake on the old stack. Let confirmed
   experiment batches finish preparation and execution. Wait for pending
   analyses, exports, imports, and standalone runs to finish. Keep the old
   workers running during this drain. Check both the UI and the old queues
   before stopping the stack's application services. Periodic worker tasks
   may appear in the queues.

   Set `legacy_checkout` and `legacy_project` to the path and Compose project
   that currently own the single-slot containers. With the default Compose
   invocation, the project is normally the old checkout's directory name.

   ```sh
   legacy_checkout=/absolute/path/to/existing/ASAREE
   legacy_project=asaree
   legacy() {
     docker compose -p "$legacy_project" --project-directory "$legacy_checkout" \
       -f "$legacy_checkout/compose.yml" "$@"
   }
   legacy ps
   legacy exec -T motoro-redis redis-cli ZRANGE arq:queue 0 -1
   legacy exec -T motoro-redis redis-cli ZRANGE arq:results 0 -1
   legacy exec -T motoro-postgres psql -X -v ON_ERROR_STOP=1 -U agentic -d asaree <<'SQL'
   SELECT status, count(*) FROM protocol_runs
   WHERE status IN ('pending', 'running', 'finalizing') GROUP BY status;
   SELECT status, count(*) FROM result_jobs
   WHERE kind = 'plan' AND status = 'queued' GROUP BY status;
   SQL
   ```

   Once the queries return no rows and the accepted user jobs have drained,
   stop the application services. Leave the old PostgreSQL container running
   for backup. Keep the original volumes and files.

   ```sh
   legacy stop asaree-frontend asaree-app asaree-worker asaree-results-worker
   ```

3. Back up both databases and the managed files after writes have stopped.
   The commands below use the default single-slot database role and `./data`
   bind mount. Include every custom storage mount referenced by the database
   in the backup. Keep the archive and the original runtime secrets private.

   ```sh
   umask 077
   snapshot_dir=$(mktemp -d "$HOME/asaree-single-slot.XXXXXXXX")
   legacy exec -T motoro-postgres pg_dump -U agentic --format=custom motoro \
     > "$snapshot_dir/motoro.dump"
   legacy exec -T motoro-postgres pg_dump -U agentic --format=custom asaree \
     > "$snapshot_dir/asaree.dump"
   sudo tar -C "$legacy_checkout/data" -cpf - . > "$snapshot_dir/data.tar"
   printf 'Snapshot directory: %s\n' "$snapshot_dir"
   ```

   Check that each command succeeds before continuing. Keep the old Redis
   container and its state for rollback. Use the hosted Redis instance for
   new work. Transient Redis state, including working memory and token
   revocation entries, is outside these database and file backups.
   [PostgreSQL pg_dump reference](https://www.postgresql.org/docs/16/app-pgdump.html)

4. Start only the hosted state services. Restore into the fresh databases
   **before** running the hosted migration. The hosted PostgreSQL container
   creates `motoro` on first boot. The command below creates `asaree`. Use the
   role from `state.env` if you chose a name other than `agentic`.

   ```sh
   state up -d --wait postgres redis
   state exec -T postgres createdb -U agentic asaree
   state exec -T postgres pg_restore -U agentic --single-transaction \
     --no-owner --no-privileges -d motoro < "$snapshot_dir/motoro.dump"
   state exec -T postgres pg_restore -U agentic --single-transaction \
     --no-owner --no-privileges -d asaree < "$snapshot_dir/asaree.dump"
   sudo tar -C /srv/asaree/data -xpf "$snapshot_dir/data.tar"
   blue run --rm --no-deps --user 0:0 \
     -e ASAREE_PREPARE_STORAGE=1 -e ASAREE_UID=1000 -e ASAREE_GID=1000 \
     migrate /app/data /app/backups
   ```

   These restore commands assign database ownership to the destination role.
   If a restore fails, resolve it before running migrations. Preserve the
   source and its backup. [PostgreSQL pg_restore reference](https://www.postgresql.org/docs/16/app-pgrestore.html)

5. [Start and activate blue](#start-and-activate-the-first-slot), then connect
   the proxy and verify through a restricted operator session before reopening
   public access. Sign in with an existing account. Open an existing
   experiment and historical result, check a registered dataset and any
   mounted knowledge bundles, and verify stored provider credentials with a
   disposable test run. Old publications with unknown release provenance
   stay readable. Publish a new experiment version to submit work to blue.

   If the checks fail before users resume writing to hosted mode, stop blue,
   restore the old proxy target, and restart the original application services:

   ```sh
   legacy start asaree-app asaree-worker asaree-results-worker asaree-frontend
   ```

   Once users have written new data to hosted mode, account for those writes
   before returning traffic to the old database.

## Start and activate the first slot

Run these commands once the fresh state services are up or the existing data
has been restored. The migration job backs up schemas that need upgrading and
runs Motoro migrations before ASAREE migrations.

```sh
blue run --rm migrate
blue up -d --wait api frontend worker results
curl --fail http://127.0.0.1:8081/ready
blue exec -T worker python -m asaree.deployment status
blue exec -T worker python -m asaree.deployment activate
```

Check for `workers_ready: true` before activation. The `/ready` endpoint
checks the API and its database and Redis dependencies. The deployment
status checks the two worker heartbeats and reports the active release.

## Connect the public HTTPS proxy

Point your reverse proxy at `127.0.0.1:8081` and preserve the public host
and HTTPS scheme. With an existing proxy, use its graceful reload to switch
the upstream. For a new proxy on Linux, copy [deploy/Caddyfile](deploy/Caddyfile)
to a host configuration directory. Set `ASAREE_INGRESS_CONFIG_DIR` to that
directory and `ASAREE_PUBLIC_HOST` to the public hostname in `state.env`.
With DNS pointing to the server and ports 80 and 443 available, start Caddy:

```sh
state --profile ingress up -d ingress
```

Check `curl --fail https://asaree.example.org/ready` using your public
hostname and verify it reports blue's digest. To switch slots later, change
the loopback port in the host Caddyfile and run
`state exec -T ingress caddy reload --config /etc/caddy/Caddyfile`.
[Caddy reload reference](https://caddyserver.com/docs/command-line#caddy-reload)

## Upgrade the execution release

These commands assume blue is active on port 8081 and green is the standby
on port 8082. Swap the names and ports for the next deployment.

1. Build or obtain the approved images and put their digests in
   `/etc/asaree/green.env`. Use the same shared database, Redis, secrets,
   and data paths as blue. Set `old_digest` from the `active_release` field
   reported by blue:

   ```sh
   blue exec -T worker python -m asaree.deployment status
   old_digest='sha256:REPLACE_WITH_ACTIVE_DIGEST_HEX'
   ```

2. Stage green. Apply migrations compatible with both releases during the
   overlap. Schedule destructive schema changes after the old release
   finishes and the rollback window ends. Verify the readiness endpoint
   reports green's digest and the status command reports both workers ready.

   ```sh
   green run --rm migrate
   green up -d --wait api frontend worker results
   curl --fail http://127.0.0.1:8082/ready
   green exec -T worker python -m asaree.deployment status
   ```

3. Open green to new submissions and close blue to new submissions with
   this command:

   ```sh
   green exec -T worker python -m asaree.deployment activate --previous "$old_digest"
   ```

   Immediately switch the HTTPS proxy upstream to port 8082 with a graceful
   reload. Check the public `/ready` endpoint for the green digest. A submission
   that reaches the blue API between activation and proxy reload receives
   a reload response. Keep these operations adjacent and serialize deploys.
4. Leave the blue API, worker, and results worker running. Blue workers may
   still use their own API for internal callbacks. Check the remaining work:

   ```sh
   blue exec -T worker python -m asaree.deployment status
   blue exec -T worker python -m asaree.deployment retire
   ```

   Retirement succeeds after blue has no accepted batches left to prepare,
   no active attempts, and no outstanding user jobs in its queues. If the
   command reports work remaining, wait and check again. Run `blue stop`
   only after retirement succeeds. Keep the pinned images available for
   provenance and local recreation.

If candidate checks fail, leave the live proxy target and execution release as
they are. After activation, accepted submissions stay on their pinned release.
A web rollback must use a web/API build compatible with the accepting execution
release. Pointing the proxy back at a retired execution slot alone will close
submissions on that API. Keep both worker sets running until their own work is
finished. Leave the shared state project running during slot changes.

## Test the cutover with an experiment

Rehearse after completing the move to hosted mode. Coordinate the test on a
shared server because opening a new execution release closes blue's
experiment versions to new submissions.

1. Stage green using steps 1 and 2 of the [update procedure](#upgrade-the-execution-release).
   To test the handoff with identical application code, build the backend
   from the same checkout with a fresh registry tag and add
   `--label "org.asaree.rehearsal=$(date -u +%Y%m%dT%H%M%SZ)"` to the build
   command. Set green's execution release to the resulting registry digest.
   Reuse the frontend image.
2. On blue, publish a disposable experiment and confirm a batch large
   enough to still be active during the switch. Check blue's status for
   `planning_batches`, `active_attempts`, or `queued_jobs` before activating
   green. An open batch preview does not count as accepted work.
3. Activate green and reload the proxy using step 3. Check that the original
   batch keeps progressing under its blue experiment version. Publish a new
   version and start a small test on green while blue is still working.
4. Check that retirement refuses while blue has accepted work. After it
   finishes, inspect the original batch's outcomes in the experiment and
   then retire and stop blue using step 4.

## Deploy a compatible web update

Use the current execution digest in the candidate slot's settings, with the new
frontend image and an optional compatible API image. Start only the candidate
`api` and `frontend`, check `/ready`, and switch the reverse proxy. Leave the
current worker and results containers in place. Keep their local API running
for internal callbacks. A web update may reuse the execution digest only when
the API's submission planning, storage contracts, and worker callbacks remain
compatible with that release.

Use a separate Compose project and unused loopback port for a web-only cutover
if both execution slots are occupied. If web and workers are already serving
from different projects, use a free project for the next candidate and retire
the superseded projects after cutover. The database gate still allows only
one accepting execution release and one draining release.

## Local use and exports

Keep using the ordinary Compose stack locally. Before upgrading it, let
accepted work finish, including work still being prepared. The experiment
package records the publication's execution identity, application image, and
software versions. Install the matching
release and reconnect models and tools to recreate the experiment locally.
Queue state and results are outside the experiment package.
