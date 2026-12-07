# WorkSphere Analytics Service (`analytics-service/`)

Implements **Assessment 05 (Python Processing Package)** and **Assessment 06 (FastAPI Analytics Service)**.

## Package Structure

- `src/worksphere_analytics/` (A05 pure-Python processing package, stdlib-only):
  - `errors.py`: `AnalyticsProcessingError`, `AnalyticsValidationError`, `InvalidTimeRangeError`, `TenantBoundaryViolationError`
  - `validation.py`: canonical lowercase UUID v1–v8 validation, UTC ISO-8601/date normalization, finite optional/non-negative hours validation (preserving `None` when source columns are absent while rejecting booleans and `NaN`/`Inf`), time-window bounds, and `assert_single_tenant_scope`
  - `models.py`: frozen validated dataclasses (`TimeWindow`, `ProjectRecord`, `TaskRecord`, `SourceCapabilities`, `MetricAvailability`, `OrganizationAnalyticsReport`, and sub-metrics) aligned with WorkSphere task/project statuses and roles
  - `aggregations.py`: deterministic distributions, overdue/due-within-7-days/unassigned counts, cycle-time average/median/p90, assignee workloads, project summaries, daily throughput, explicit `metric_availability` (`"available" | "partial" | "unavailable"`), and `build_organization_analytics_report`
- `src/worksphere_analytics/api/` (A06 FastAPI service):
  - `auth.py`: HMAC-SHA256 service-to-service token verification (`iss`, `aud`, `iat`, `exp`, max TTL, `key_id`, `actor_user_id`, `organization_id`, `role`, `session_token_hash`, `nonce`) using `hmac.compare_digest`, least-privilege `ANALYTICS_ALLOWED_ROLES = ("owner", "admin", "manager")`, and `NonceReplayStore`
  - `repository.py`: `AnalyticsRepository` protocol (`fetch_organization_snapshot(organization_id, *, session_token_hash)`) and `InMemoryAnalyticsRepository` (isolated test double only)
  - `postgres_repository.py`: read-only `PostgresAnalyticsRepository` adapter (DB-API 2.0 `Connection` protocol, parameterized `%s` SQL, `BEGIN READ ONLY`, `set_config('app.current_session_token_hash', ...)`, `worksphere_auth.is_current_member(...)`, `set_config('app.current_organization_id', ...)`, guaranteed `ROLLBACK` + close on failure, explicit `SourceCapabilities` for `0006`)
  - `redis_replay.py`: `RedisNonceReplayStore` adapter using atomic `SET key "1" EX ttl NX` semantics (fails closed `503` on outage)
  - `schemas.py`: strict Pydantic v2 response/error models (`ConfigDict(extra="forbid")`, `MetricAvailabilitySchema`, nullable unavailable fields)
  - `config.py` & `main.py`: typed `AnalyticsRuntimeConfig` reading runtime environment variables only (no `.env` file loading, no wildcard CORS, production fail-closed checks) and Uvicorn entrypoint
  - `app.py`: `create_app(...)` factory exposing health, readiness, and tenant-scoped analytics routes

## Endpoints

| Endpoint | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/api/v1/health` | `GET` | Public | Liveness check (`status: "ok"`) |
| `/api/v1/health/ready` | `GET` | Public | Readiness check (`503` if auth config, replay store, or repository missing) |
| `/api/v1/analytics/overview` | `GET` | Signed Service Context (`owner\|admin\|manager`) | Full organization analytics report |
| `/api/v1/analytics/projects` | `GET` | Signed Service Context (`owner\|admin\|manager`) | Per-project completion, blocked, overdue, and hours breakdown |
| `/api/v1/analytics/workloads` | `GET` | Signed Service Context (`owner\|admin\|manager`) | Overdue risk summary and per-assignee workload breakdown |
| `/api/v1/analytics/throughput` | `GET` | Signed Service Context (`owner\|admin\|manager`) | Cycle-time stats and daily created/completed series |

## Role Compatibility Matrix

- **Organization Owner (`owner`)**: Permitted (`200`) via verified organization membership.
- **Organization Admin (`admin`)**: Permitted (`200`) via verified organization membership.
- **Project Manager (`manager`)**: Permitted (`200`) via verified organization membership.
- **Team Member (`member`)**: Denied (`403 ANALYTICS_FORBIDDEN`) under least-privilege analytics access in both Express and FastAPI.
- **Platform Administrator (`platform_admin_grants`)**: Denied tenant analytics unless the actor also holds an eligible `owner|admin|manager` organization membership; unmapped `"platform_admin"` claim fails closed (`401`) in service tokens.
- **Auditor (`auditor`)**: Not defined in WorkSphere `membership_role` (`0001`–`0008` define `owner`, `admin`, `manager`, `member`); rejected fail-closed (`401`).

## Security, Session Handoff, and Replay Boundary

- Every `/api/v1/analytics/*` route derives `organization_id`, `actor_user_id`, `role`, and `session_token_hash` strictly from the verified HMAC-SHA256 signed service context token (`Authorization: Bearer <token>` or `X-WorkSphere-Service-Context`). Cross-language Node.js <-> Python byte-for-byte signing parity is verified against [analytics-signing-parity.fixture.json](../tests/fixtures/analytics-signing-parity.fixture.json).
- Express (`backend/src/routes/analytics.js`, `backend/src/analytics/{signing,client}.js`) authenticates session cookies (`request.auth.sessionTokenHash`), checks organization membership via `withTenantContext`, enforces `owner|admin|manager`, ignores client-supplied service headers/signing keys, signs short-lived HMAC-SHA256 tokens carrying `session_token_hash` server-side, enforces timeouts (`504`), and sanitizes upstream `5xx`/malformed payloads (`502`/`503`).
- Any client-supplied `?organization_id` or `X-Organization-Id` differing from the verified token's `organization_id` is rejected with `403 CROSS_TENANT_FORBIDDEN`. Any client-supplied `?session_token_hash` (`400`/`403`) or `X-Session-Token-Hash` (`403 SESSION_CONTEXT_OVERRIDE_FORBIDDEN`) is rejected fail-closed, and `session_token_hash` is never returned in API responses or logs.
- `PostgresAnalyticsRepository` passes the verified `session_token_hash` per request into `BEGIN READ ONLY` -> `set_config('app.current_session_token_hash', ..., true)` -> `worksphere_auth.is_current_member(...)` -> `set_config('app.current_organization_id', ..., true)` without modifying migrations or bypassing `FORCE RLS`. Long-term dedicated analytics service-role DB access (without forwarding session digests) would require an approved future PostgreSQL role/RLS policy migration.

## Analytics Data Quality & Migration `0006` Capability Matrix

`metric_availability` on every analytics response (`"available" | "partial" | "unavailable"`) separates real `0`/`0.0` metrics from unsupported schema columns:

| Metric Group | Under Migration `0006` (`PostgresAnalyticsRepository`) | With Task Optional Fields Present |
| --- | --- | --- |
| `status_and_priority` | `available` | `available` |
| `overdue_and_unassigned` | `available` (uses `due_date`, `assignee_user_id`, `status`) | `available` |
| `project_and_assignee_counts` | `available` | `available` |
| `daily_created_throughput` | `available` (`tasks.created_at`) | `available` |
| `daily_completed_throughput` | `unavailable` (`completed_count = null`; no `completed_at` in `0006`) | `available` / `partial` |
| `cycle_time` | `unavailable` (`average/median/p90 = null`) | `available` / `partial` |
| `estimated_hours` | `unavailable` (`total_estimated_hours` & breakdowns `null`) | `available` (`0.0` when genuinely `0.0`) / `partial` |
| `logged_hours` | `unavailable` (`total_logged_hours` & breakdowns `null`) | `available` (`0.0` when genuinely `0.0`) / `partial` |

## Remaining Production Blockers (Do Not Claim Production Completion)

1. **Live Redis & PostgreSQL server provisioning:** `redis>=5.0.0` and `psycopg>=3.1.0` are declared in `pyproject.toml` (`api` extras) and installed in `.venv`, and `config.py` wires `RedisNonceReplayStore` + `PostgresAnalyticsRepository`, **but** no live Redis or PostgreSQL `0006` server is provisioned in this environment (`InMemoryNonceReplayStore` is restricted to `WORKSPHERE_ENV=test`).
2. **Schema optional fields (`0006`):** `public.tasks` in `0006` omits `completed_at`, `estimated_hours`, and `logged_hours` (reported explicitly as `None` with `metric_availability = "unavailable"`). A dedicated non-session DB analytics role/RLS policy remains a future migration decision.
3. **End-to-end live cross-service run:** Express -> FastAPI -> Redis -> PostgreSQL live integration remains pending until live Redis and PostgreSQL (`0006`) instances are provisioned.

## Startup & Environment Variable Names

Run via Uvicorn entrypoint (`python -m worksphere_analytics.api.main`):

- Required runtime env var **NAMES**: `WORKSPHERE_ENV` (`development` | `test` | `production`), `WORKSPHERE_ANALYTICS_HMAC_KEY_ID`, `WORKSPHERE_ANALYTICS_HMAC_KEY`.
- Required in `production`: `WORKSPHERE_ANALYTICS_ISSUER`, `WORKSPHERE_ANALYTICS_AUDIENCE`, `WORKSPHERE_ANALYTICS_REDIS_URL` (`redis://`/`rediss://`), `WORKSPHERE_ANALYTICS_DATABASE_URL` (`postgresql://`/`postgres://`), plus Python drivers `redis>=5.0.0` and `psycopg>=3.1.0`.
- PostgreSQL connections always pass `sslmode=verify-full` to libpq, validating both the certificate chain and endpoint hostname. Set `WORKSPHERE_ANALYTICS_DATABASE_CA_CERT_PATH` to an absolute path when the provider CA is not in libpq's default root bundle; the file must exist and be readable. In containers, mount the CA bundle read-only at that path. If unset, libpq's default root certificate location is used and connection fails closed if it cannot validate the server.
- Do not add `ssl*` query parameters to `WORKSPHERE_ANALYTICS_DATABASE_URL`; the application rejects them so URL parsing cannot override the verified TLS settings. The URL hostname is the name verified by `sslmode=verify-full`.
- Optional: `WORKSPHERE_ANALYTICS_HOST` (default `127.0.0.1`), `WORKSPHERE_ANALYTICS_PORT` (default `8000`), `WORKSPHERE_ANALYTICS_DB_STATEMENT_TIMEOUT_MS` (`100`–`60000`, default `5000`), `WORKSPHERE_ANALYTICS_ALLOW_TEST_INMEMORY` (`1` permitted only when `WORKSPHERE_ENV=test`).
- Failure behavior: fails closed on startup (`AnalyticsConfigurationError`) if env config or `redis`/`psycopg` drivers are missing in production, and fails closed with `503` on Redis/PostgreSQL outages or statement timeouts.

### Local Startup (Production-Style with Provisioned DB/Redis)

```powershell
# PowerShell: set required variables for your environment before starting
$env:WORKSPHERE_ENV = "production"
$env:WORKSPHERE_ANALYTICS_HOST = "127.0.0.1"
$env:WORKSPHERE_ANALYTICS_PORT = "8000"
$env:WORKSPHERE_ANALYTICS_ISSUER = "worksphere-business-api"
$env:WORKSPHERE_ANALYTICS_AUDIENCE = "worksphere-analytics-service"
$env:WORKSPHERE_ANALYTICS_HMAC_KEY_ID = "<key-id>"
$env:WORKSPHERE_ANALYTICS_HMAC_KEY = "<43-char-base64url-32-byte-secret>"
$env:WORKSPHERE_ANALYTICS_REDIS_URL = "redis://127.0.0.1:6379/0"
$env:WORKSPHERE_ANALYTICS_DATABASE_URL = "postgresql://<role>:<password>@<host>:5432/<db>"
$env:WORKSPHERE_ANALYTICS_DB_STATEMENT_TIMEOUT_MS = "5000"
.\analytics-service\.venv\Scripts\python.exe -m worksphere_analytics.api.main
```

## Sample Requests & Responses

### `GET /api/v1/health/ready` (Public)

```http
GET /api/v1/health/ready HTTP/1.1
Host: 127.0.0.1:8000
```

```json
{
  "status": "ready",
  "service": "worksphere-analytics",
  "auth_configured": true,
  "replay_store_ready": true,
  "repository_ready": true
}
```

### `GET /api/v1/analytics/overview` (Signed Service Context, Migration `0006`)

```http
GET /api/v1/analytics/overview?start_date=2026-12-01&end_date=2026-12-01&as_of_date=2026-12-02 HTTP/1.1
Host: 127.0.0.1:8000
Authorization: Bearer <base64url_claims>.<base64url_hmac_sha256>
```

```json
{
  "organization_id": "11111111-1111-4111-8111-111111111111",
  "as_of_date": "2026-12-02",
  "window_start": "2026-12-01",
  "window_end": "2026-12-01",
  "total_projects": 1,
  "active_projects": 1,
  "total_tasks": 1,
  "completion_rate_pct": 100.0,
  "total_estimated_hours": null,
  "total_logged_hours": null,
  "metric_availability": {
    "status_and_priority": "available",
    "overdue_and_unassigned": "available",
    "project_and_assignee_counts": "available",
    "daily_created_throughput": "available",
    "daily_completed_throughput": "unavailable",
    "cycle_time": "unavailable",
    "estimated_hours": "unavailable",
    "logged_hours": "unavailable"
  },
  "status_distribution": [
    { "key": "todo", "count": 0, "percentage": 0.0 },
    { "key": "in_progress", "count": 0, "percentage": 0.0 },
    { "key": "blocked", "count": 0, "percentage": 0.0 },
    { "key": "done", "count": 1, "percentage": 100.0 }
  ],
  "priority_distribution": [
    { "key": "low", "count": 0, "percentage": 0.0 },
    { "key": "normal", "count": 0, "percentage": 0.0 },
    { "key": "high", "count": 1, "percentage": 100.0 },
    { "key": "urgent", "count": 0, "percentage": 0.0 }
  ],
  "overdue_metrics": {
    "overdue_count": 0,
    "due_within_7_days_count": 0,
    "unassigned_open_count": 0
  },
  "cycle_time": {
    "completed_sample_count": 0,
    "average_hours": null,
    "median_hours": null,
    "p90_hours": null
  },
  "project_summaries": [
    {
      "project_id": "33333333-3333-4333-8333-333333333331",
      "name": "Roadmap",
      "status": "active",
      "total_tasks": 1,
      "done_tasks": 1,
      "blocked_tasks": 0,
      "overdue_tasks": 0,
      "completion_rate_pct": 100.0,
      "estimated_hours": null,
      "logged_hours": null
    }
  ],
  "assignee_workloads": [
    {
      "assignee_user_id": "44444444-4444-4444-8444-444444444441",
      "total_tasks": 1,
      "open_tasks": 0,
      "blocked_tasks": 0,
      "done_tasks": 1,
      "overdue_tasks": 0,
      "estimated_hours": null,
      "logged_hours": null
    }
  ],
  "daily_throughput": [
    {
      "day": "2026-12-01",
      "created_count": 1,
      "completed_count": null
    }
  ]
}
```

> Note: `/api/v1/analytics/projects`, `/api/v1/analytics/workloads`, and `/api/v1/analytics/throughput` accept the same `Authorization: Bearer <token>` and optional `start_date`/`end_date`/`as_of_date` query parameters and return focused slices of the schema above (`projects`, `overdue_metrics` + `workloads`, or `cycle_time` + `daily_throughput`) with `metric_availability`.

## Verification Commands

```powershell
# 1. DB-free compile, dependency check, and full A05/A06 + Node/Python parity suite
.\analytics-service\.venv\Scripts\python.exe -m pip check
.\analytics-service\.venv\Scripts\python.exe -m compileall -q analytics-service\src analytics-service\tests
.\analytics-service\.venv\Scripts\python.exe -m pytest analytics-service\tests -v

# 2. Express <-> FastAPI gateway contract tests
Set-Location backend
node --test test\unit\analytics-integration.test.js

# 3. Safe read-only live-integration preflight (checks env, PostgreSQL metadata, and Redis PING without printing secrets)
.\analytics-service\.venv\Scripts\python.exe -m worksphere_analytics.api.preflight

# 4. Optional operator-supplied authenticated RLS snapshot smoke check (supply an existing org UUID & active session SHA-256 locally; never invent or commit values)
# Set process-local env vars WORKSPHERE_PREFLIGHT_ORG_ID and WORKSPHERE_PREFLIGHT_SESSION_HASH first, then:
.\analytics-service\.venv\Scripts\python.exe -c "import os; from worksphere_analytics.api.config import build_postgres_analytics_repository; repo = build_postgres_analytics_repository(os.environ['WORKSPHERE_ANALYTICS_DATABASE_URL']); projects, tasks = repo.fetch_organization_snapshot(os.environ['WORKSPHERE_PREFLIGHT_ORG_ID'], session_token_hash=os.environ['WORKSPHERE_PREFLIGHT_SESSION_HASH']); print({'projects': len(projects), 'tasks': len(tasks), 'capabilities': repo.source_capabilities()})"
```
