# WorkSphere

Multi-tenant SaaS platform for organizations to plan projects, assign work, collaborate, automate workflows, receive realtime updates, integrate external webhooks, and analyze team performance.

> **Status:** Core frontend, Express Business API gateway, isolated Authentication Service, PostgreSQL migrations `0001`–`0016`, scanner-gated private attachment routes, analytics, workers, integrations, Docker/CI configuration, API documentation, and incident runbooks have recorded checks. Latest local DB-free results: backend syntax and 328/328 unit tests; frontend lint, TypeScript check, production build, and 31/31 unit tests; worker syntax and 34/34 tests; analytics dependency check, compile, and 42/42 pytest (including 6/6 processing tests); the cross-service/infrastructure contract selection passed 6/6. These are local or mocked results, not live-service evidence. GitHub Actions run `47717876225` passed on commit `0ba3a4b41b64a2b519936ba89c8ce81ebb8ae700`; local changes have not been run by GitHub. No deployable WorkSphere project is available in the connected Vercel account; the only connected Render service is an unrelated protected service and was not touched. No deployment was performed. Migration `0016` was learner-reported validated on isolated PostgreSQL `17.12`; Neon PostgreSQL `18.7` remains blocked by unresolved role/ACL prerequisites. Docker runtime, live routes, Redis/BullMQ, malware scanning, and production deployment (`A14: BLOCKED`) remain unverified.

## Stack

- **Frontend:** Next.js 15 App Router, React 19, TypeScript (`frontend/`)
- **Core API & Isolated Auth Service:** Node.js, Express (`backend/`)
- **Database:** PostgreSQL 17 with `FORCE ROW LEVEL SECURITY` and least-privilege roles (`database/migrations/`)
- **Analytics:** Pure-Python package (`worksphere_analytics`) & FastAPI analytics service (`analytics-service/`)
- **Realtime & Background Jobs:** Tenant-scoped SSE (`backend/src/routes/events.js`) and retry/DLQ/outbox worker engine (`workers/`)
- **Containers & CI:** Multi-stage Dockerfiles + Compose (`infrastructure/docker/`) and GitHub Actions (`.github/workflows/`)

## Implemented functionality

- **Frontend (frontend/):** Public landing page, cookie-backed login and registration, server-guarded workspace and platform routes, role presentations, GET-based organization switching, and workspace views (verified with mocked Playwright E2E; scoped local HTTP/PostgreSQL tests cover selected backend routes, while broader live workflows remain pending).
- **Business API & Auth Service (`backend/`):** Health/readiness probes, gateway proxy `/api/v1/auth/*` to an isolated `auth-service`, organization discovery and creation, platform status, projects/milestones/tasks/comments/activity with optimistic locking and `notification_outbox` triggers, invitations/teams/restricted member roster, scanner-gated attachment routes (`0015`–`0016`, fail-closed by default), signed FastAPI analytics proxy, tenant-scoped SSE stream, and SSRF-safe signed webhook routes.
- **PostgreSQL Tenant Model (`database/`):** Forward migration files `0001`–`0016` (validated end-to-end on an isolated disposable PostgreSQL `17.12` cluster on `2026-12-07`; production Neon `18.7` remains unapplied). Session-digest identity derivation uses `withTenantContext` and verified database membership context, with separate `worksphere_app`, `worksphere_authn`, `worksphere_migrator`, `worksphere_worker`, and `worksphere_rate_limit_owner` roles.
- **Analytics & Workers (`analytics-service/`, `workers/`):** Typed delivery/cycle-time aggregations, FastAPI HMAC-verified endpoints with mocked Redis/Postgres adapters, bounded backoff/DLQ worker engine, `OutboxBridge`, and webhook transport.

## Project structure

- `frontend/` — Next.js App Router UI, role workspaces, unit tests (`test/*.test.mjs`), and mocked Playwright E2E (`e2e/`)
- `backend/` — Express Business API gateway, isolated Authentication Service (`src/auth-service/`), migrations runner, unit tests (`test/unit/`), and gated PostgreSQL suites (`test/integration/`)
- `database/migrations/` — Forward PostgreSQL migration files `0001`–`0016`
- `analytics-service/` — Pure-Python analytics package and FastAPI service + pytest suite
- `workers/` — Job contracts, backoff/DLQ runner, `OutboxBridge`, and webhook transport + unit tests
- `tests/` — Cross-service HTTP tenant-isolation security tests (`tests/security/`), signing fixtures (`tests/fixtures/`), and repo contract tests (`tests/unit/`)
- `docs/` — Architecture diagrams (`docs/architecture/`), OpenAPI 3.1 spec (`docs/api/openapi.json`), incident playbooks (`docs/incident-reports/`), assessment evidence, and [assessment tracker](docs/ASSESSMENT_TRACKER.md)
- `infrastructure/docker/` — Multi-stage non-root Dockerfiles, isolated multi-service `compose.yml`, and `env.template`
- `postman/` — Zero-secret Postman v2.1 collection and local environment template

## Prerequisites & safe environment setup

- **Runtimes:** Node.js `22.23.5` (Node 22+ baseline) and npm `10.9.9`; Python `3.11+` (`analytics-service\.venv` for pytest); local PostgreSQL `17` only for database migrations or gated integration suites.
- **Templates:** Use [`.env.example`](.env.example), [`backend/.env.example`](backend/.env.example), [`frontend/.env.example`](frontend/.env.example), and [`infrastructure/docker/env.template`](infrastructure/docker/env.template) as non-secret reference templates (`<CHANGE_ME>` placeholders).
- **Credential Isolation:** Never commit `.env*` files or place auth credentials (`WORKSPHERE_AUTH_*` / `worksphere_authn`) and migration credentials (`MIGRATION_DATABASE_URL` / `worksphere_migrator`) into a shared dotenv file or the business process (`worksphere_app`). See [`backend/README.md`](backend/README.md) and [`backend/src/config/environment.js`](backend/src/config/environment.js).

## Database migrations

Migrations are applied using `worksphere_migrator` only against an explicit loopback PostgreSQL target with its provisioned `worksphere-local-instance:v1:<uuid>` comment marker:

```powershell
Set-Location backend
$env:WORKSPHERE_EXPECTED_DATABASE = "<local_database_name>"
$env:WORKSPHERE_EXPECTED_MIGRATION_ROLE = "worksphere_migrator"
$env:WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS = "127.0.0.1"
$env:WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT = "5432"
$env:WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID = "<provisioned_instance_uuid>"
# Configure MIGRATION_DATABASE_URL privately in process memory before running:
npm.cmd run db:migrate
```

See [`database/README.md`](database/README.md) and [`backend/README.md`](backend/README.md) for prerequisite role grants and safety guards.

## Local development & test commands

### Local development

```powershell
# Terminal 1: Isolated Auth Service (requires WORKSPHERE_AUTH_* process env vars)
Set-Location backend; $env:NODE_ENV = "development"; npm.cmd run dev:auth

# Terminal 2: Business API Gateway (requires DATABASE_URL as worksphere_app)
Set-Location backend; $env:NODE_ENV = "development"; npm.cmd run dev

# Terminal 3: Next.js Frontend (rewrites /api/v1/* to WORKSPHERE_API_ORIGIN, default http://127.0.0.1:4000)
Set-Location frontend; npm.cmd run dev

# Optional Terminal 4: FastAPI Analytics Service (requires analytics env vars)
Set-Location analytics-service; .\.venv\Scripts\python.exe -m worksphere_analytics.api.main
```

### Verification commands (DB-Free / Mock-Backed)

```powershell
# Backend syntax checks and DB-free HTTP/unit tests
Set-Location backend; npm.cmd run check; npm.cmd run test:unit

# Workers queue, DLQ, outbox bridge, and webhook transport tests
Set-Location workers; npm.cmd run check; npm.cmd test

# Frontend lint, unit tests, and mocked Playwright E2E
Set-Location frontend; npm.cmd run lint; npm.cmd test; npm.cmd run test:e2e

# Python analytics package and FastAPI ASGI/parity tests
Set-Location analytics-service; .\.venv\Scripts\python.exe -m pytest

# Cross-service tenant-isolation and infrastructure/docs contract tests
node --test tests/security/cross-tenant-boundary.test.js tests/unit/*.test.js
```

Gated live PostgreSQL suites (`a02-http-postgres.integration.test.js`, `test:postgres:tasks`, `test:postgres:invitations-teams`, `test:postgres:security`, `transactions.integration.test.js`, `migrations.integration.test.js`) skip unless their dedicated local isolation variables (plus `NODE_ENV=test` and `CORS_ORIGIN` for `a02-http-postgres.integration.test.js`) are explicitly configured.

## Docker Compose

The full multi-service isolated Compose definition is located at [`infrastructure/docker/compose.yml`](infrastructure/docker/compose.yml) (see [`infrastructure/docker/README.md`](infrastructure/docker/README.md)). A minimal root [`docker-compose.yml`](docker-compose.yml) also exists for local backing PostgreSQL/Redis containers (requiring explicit `POSTGRES_PASSWORD`). Docker Engine / `docker compose` is not installed on this Windows workstation, so container builds and live Compose execution have not been run.

## Deployment status & known limitations

- **Assessment status:** **A01–A04, A06–A13, A15:** `PARTIAL`; **A05:** `IMPLEMENTED` (`28` recorded pytest passes across `analytics-service/tests/`); **A14:** `BLOCKED` (no verified live deployment, managed PostgreSQL/Redis, or TLS ingress).
- **Known limitations:** A02 organization creation, member role/removal, and scanner-gated attachment routes (`0015`–`0016`) are implemented; isolated disposable PostgreSQL `17.12` validation covered migrations 0001 through 0016 (learner-reported from a fresh isolated PostgreSQL 17.12 cluster; not production evidence and not rerun in this task)` (`2026-12-07`), and the separately reported Stage 2 PostgreSQL `17` database verified `0001`–`0014` (`a02-org-management.integration.test.js` `1/1`). Remaining work includes live malware-scanner integration and private persistent object storage for attachments (currently fail-closed), scheduled rate-limit/attachment cleanup workers, broader Express HTTP/PostgreSQL route coverage, auth proxy verification, Redis 7 / BullMQ provisioning, live worker delivery, and production deployment. Mock-backed and DB-free tests do not prove live integration.

See [the 15-area assessment tracker](docs/ASSESSMENT_TRACKER.md) and [the requirement register](.worksphere-ai/REQUIREMENTS.md) for verified evidence and remaining gaps.
