# Docker & Environment Configuration (A09)

This directory defines containerized builds, network isolation boundaries, and least-privilege runtime configuration templates for WorkSphere.

## Container Images & Security Hardening

PostgreSQL client connections verify the server certificate and hostname. Compose enables PostgreSQL TLS and requires externally supplied server certificate and private-key files through `WORKSPHERE_POSTGRES_SERVER_CERT_HOST_PATH` and `WORKSPHERE_POSTGRES_SERVER_KEY_HOST_PATH`; neither file belongs in the repository. The server certificate must include `DNS:postgres` in its subject alternative names and chain to the trusted CA bundle. Provide `WORKSPHERE_POSTGRES_CA_BUNDLE_HOST_PATH` as the host path to that CA bundle; Compose mounts it read-only into each database client at `/run/worksphere/postgres/ca.crt`. Set the backend, auth, analytics and worker CA-path variables to that in-container path. Ensure the server key is protected on the host and readable by the container's PostgreSQL user; Docker Desktop/Windows bind-mount permissions and actual TLS handshakes remain runtime verification requirements. The analytics and worker URLs must not contain `ssl*` query parameters; those clients enforce verified TLS in code. Backend and auth pool settings also enforce certificate validation and use their dedicated CA-path variables.

- [`frontend.Dockerfile`](frontend.Dockerfile): Multi-stage `node:22-alpine` build running as unprivileged user `worksphere` on port `3000`.
- [`backend.Dockerfile`](backend.Dockerfile): Multi-stage `node:22-alpine` (`npm ci --omit=dev`) running as unprivileged user `worksphere` for either `node src/launch-service.js business` (`4000`) or `node src/launch-service.js auth` (`4100`), stripping auth credentials from the business child environment via `environment.js`.
- [`analytics.Dockerfile`](analytics.Dockerfile): Multi-stage `python:3.12-slim` virtual-env build (`pip install ".[api]"`) running `python -m worksphere_analytics.api.main` as unprivileged user `worksphere` on port `8000`.
- [`workers.Dockerfile`](workers.Dockerfile): Unprivileged `node:22-alpine` image scoped to `workers/src/` (`workers` Compose profile; full long-running polling activates once `bullmq`/`ioredis` and PostgreSQL migration `0010` are approved).
- [`.dockerignore`](../../.dockerignore): Excludes `.git`, `.venv`, `node_modules`, `.next`, `.env*` secret files, evidence captures, and backup files from Docker build contexts.

## Network Isolation & Credential Separation (`compose.yml`)

- `backend_internal` (`internal: true`): Hosts `postgres`, `redis`, `auth`, `analytics`, and `workers` with zero direct public ingress.
- `edge_net`: Exposes only `frontend` and `backend` edge ports bound to `127.0.0.1` for reverse proxy / TLS termination.
- Service credential boundaries match [`environment.js`](../../backend/src/config/environment.js), [`auth-service/config.js`](../../backend/src/auth-service/config.js), [`api/config.py`](../../analytics-service/src/worksphere_analytics/api/config.py), and [`next.config.ts`](../../frontend/next.config.ts):
  - `auth` receives ONLY `WORKSPHERE_AUTH_DATABASE_URL` (`worksphere_authn`) and `WORKSPHERE_AUTH_TICKET_KEY`.
  - `backend` receives `DATABASE_URL` (`worksphere_app`), `AUTH_SERVICE_ORIGIN`, and `ANALYTICS_SERVICE_*`.
  - `workers` receives `WORKSPHERE_WORKER_ENV`, `WORKSPHERE_WORKER_DATABASE_URL` (`worksphere_worker`), and `WORKSPHERE_WORKER_REDIS_URL`; generic `WORKSPHERE_REDIS_URL` is not part of the worker runtime contract.
  - Production mode (`NODE_ENV=production` / `WORKSPHERE_ENV=production`) requires an HTTPS ingress/internal proxy in front of `backend`, `auth`, and `analytics` (enforced by `next.config.ts`, `auth-proxy.js`, and `analytics/client.js`), plus live `psycopg`/`redis` Python drivers for `analytics`.

The analytics image's Docker `HEALTHCHECK` calls `/api/v1/health` for liveness. The Compose health check calls `/api/v1/health/ready` so `service_healthy` dependencies wait for its database and Redis dependencies. The backend Compose health check likewise uses `/api/v1/health/ready` before the frontend starts. This does not provide two simultaneous Docker health states; orchestrators with separate probe types should use `/api/v1/health` for liveness and `/api/v1/health/ready` for readiness.

`infrastructure/docker/compose.yml` is the repository's full-stack Compose file; root `docker-compose.yml` contains only PostgreSQL and Redis. Compose deployment is not yet runtime-verified. The current configuration requires externally supplied TLS-capable internal origins and exact auth gateway peer addresses, but this Compose file does not provision an internal TLS proxy or stable gateway addresses. Do not substitute plain HTTP, broad trust ranges, or guessed addresses in production. Attachment storage is not configured as a persistent private volume and uploads remain disabled by the default unavailable malware scanner.

## Local Validation Status

Docker Engine / `docker compose` CLI is **not installed** on this Windows workstation, so container image builds and live container startup have **not** been executed. Structural contracts (non-root `USER`, base image pinning, `.dockerignore` secret exclusions, worker variable names, readiness/liveness paths and env-key parity) are checked via `node --test tests/unit/a09-docker-config.test.js`.
