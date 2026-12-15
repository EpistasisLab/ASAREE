# Hosted deployment with Docker Compose

Use two release slots behind an existing HTTPS reverse proxy. The ordinary
`compose.yml` remains the single-slot local setup. Hosted slots share a
PostgreSQL instance, Redis, and the managed data directory. Start both workers
for an execution upgrade. Start only the API and frontend in the second slot
for a compatible web update.

## Prepare the host

Keep runtime settings outside the build context. Use a Compose interpolation
file for each slot. The file supplies:

| Setting | Example or purpose |
| --- | --- |
| `ASAREE_HOSTED_SLOT` | `blue` or `green`. Use the same value in the project name. |
| `ASAREE_SLOT_PORT` | Loopback port, such as `8081` or `8082`. |
| `ASAREE_RUNTIME_REPOSITORY` | Registry repository for the application image, without a tag. |
| `ASAREE_EXECUTION_RELEASE` | The application image's registry digest, including `sha256:`. |
| `ASAREE_FRONTEND_IMAGE` | Digest-qualified image built from `frontend/Dockerfile` with target `hosted`. |
| `ASAREE_API_IMAGE` | Optional digest-qualified API image for a compatible web update. |
| `ASAREE_HOSTED_RUNTIME_FILE` | Absolute path to the shared runtime settings file. |
| `ASAREE_HOSTED_DATA`, `ASAREE_HOSTED_BACKUPS` | Absolute paths to shared directories writable by container UID/GID 1000. |

The runtime file sets `ASAREE_DATABASE_URL` and `ASAREE_PRODUCT_DATABASE_URL`
with the async PostgreSQL driver, using the `postgres` hostname and databases
`motoro` and `asaree`. Set `ASAREE_REDIS_URL=redis://redis:6379/0`, the shared
authentication and provider settings, and the public frontend origin and OAuth
callback. Keep those settings and the data mount consistent across both slots.
The state project takes `ASAREE_POSTGRES_USER` and `ASAREE_POSTGRES_PASSWORD` in a
separate interpolation file. PostgreSQL and Redis have no published host ports.

```sh
docker compose --env-file /etc/asaree/state.env -f compose.hosted-state.yml up -d --wait

blue() { docker compose --env-file /etc/asaree/blue.env -p asaree-blue -f compose.hosted.yml "$@"; }
green() { docker compose --env-file /etc/asaree/green.env -p asaree-green -f compose.hosted.yml "$@"; }

blue run --rm migrate
blue up -d --wait api frontend worker results
curl --fail http://127.0.0.1:8081/ready
blue exec -T worker python -m asaree.deployment activate
```

Point the reverse proxy at `127.0.0.1:8081`, preserve the public host and HTTPS
scheme, and check sign-in and a test run through the public URL. On Linux you
can use the included Caddy configuration. Copy [deploy/Caddyfile](deploy/Caddyfile)
to a host configuration directory, set `ASAREE_INGRESS_CONFIG_DIR` to that
directory and `ASAREE_PUBLIC_HOST` to the public hostname in `state.env`, then run:

```sh
state() { docker compose --env-file /etc/asaree/state.env -f compose.hosted-state.yml "$@"; }
state --profile ingress up -d ingress
```

To switch slots, change the loopback port in the host Caddyfile and run
`state exec -T ingress caddy reload --config /etc/caddy/Caddyfile`.

If migrating an
existing single-slot deployment, finish its accepted work, stop its workers,
and migrate or restore the existing database and shared storage deliberately
before enabling hosted mode. Preexisting publications without a release pin
remain readable. Publish a new version to submit to the hosted workers.

## Upgrade the execution release

1. Put the new image digests and loopback port in the other slot's settings.
   Run `green run --rm migrate`. The command backs up both schemas when a
   migration is pending and applies Motoro before ASAREE. Apply only changes
   compatible with both releases. Schedule destructive schema changes after
   the old release finishes and the rollback window ends.
2. Run `green up -d --wait api frontend worker results`. Verify
   `curl --fail http://127.0.0.1:8082/ready` and
   `green exec -T api python -m asaree.deployment status`. Readiness checks API
   startup, both databases, Redis, and both worker heartbeats. Exercise the
   release with a representative submission in a disposable environment
   before making it available to users.
3. Run `green exec -T worker python -m asaree.deployment activate --previous OLD_DIGEST`,
   supplying the active slot's digest. This atomically closes the previous
   execution release to submissions and opens the new one. Switch the HTTPS
   proxy upstream to port 8082 with a graceful reload immediately afterward.
   A submission that reaches the old API after activation receives a reload
   response. Keep these two operations adjacent and serialize deploys.
4. Leave the blue API, worker, and results worker running. Old workers may
   still need the blue API for internal callbacks. Check
   `blue exec -T api python -m asaree.deployment status`. If
   `blue exec -T api python -m asaree.deployment retire` succeeds, the old release
   has no accepted batches left to prepare, no active attempts, and no
   outstanding user jobs in its queues. Then run `blue stop`. Keep the pinned
   images available in the registry for provenance and local recreation.

If candidate checks fail, leave the live proxy target and execution release as
they are. After activation, accepted submissions stay on their pinned release.
A web rollback must use a web/API build compatible with the accepting execution
release. Pointing the proxy back at a retired execution slot alone will close
submissions on that API. Keep both worker sets running until their own work is
finished. Leave the shared state project running during slot changes.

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
