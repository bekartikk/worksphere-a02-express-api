# Docker & Environment Configuration (A09)

This directory defines containerized builds, network isolation boundaries, and least-privilege runtime configuration templates for WorkSphere.

## Container Images & Security Hardening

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
  - Production mode (`NODE_ENV=production` / `WORKSPHERE_ENV=production`) requires an HTTPS ingress/internal proxy in front of `backend`, `auth`, and `analytics` (enforced by `next.config.ts`, `auth-proxy.js`, and `analytics/client.js`), plus live `psycopg`/`redis` Python drivers for `analytics`.

## Local Validation Status

Docker Engine / `docker compose` CLI is **not installed** on this Windows workstation, so container image builds and live container startup have **not** been executed. Structural contracts (non-root `USER`, base image pinning, `.dockerignore` secret exclusions, and env-key parity) are verified via `node --test tests/unit/a09-docker-config.test.js`.
