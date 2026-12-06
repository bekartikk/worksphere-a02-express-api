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

1. **Redis driver & infrastructure:** `redis` Python package is not installed in `.venv` and no Redis server is provisioned (`RedisNonceReplayStore` is verified against mocks only; `InMemoryNonceReplayStore` is not production-safe).
2. **PostgreSQL Python driver & schema parity:** No Python PostgreSQL driver (`psycopg`) is installed in `.venv`, migration `0006_task_management.sql` is not yet applied on `worksphere_local_test`, and `public.tasks` in `0006` omits `completed_at`, `estimated_hours`, and `logged_hours` (reported explicitly as `None` with `metric_availability = "unavailable"`). A dedicated non-session DB analytics role/RLS policy remains a future migration decision.
3. **End-to-end live cross-service run:** Express -> FastAPI -> Redis -> PostgreSQL live integration remains blocked until Redis, `psycopg`, and `0006` provisioning are approved.

## Running DB-Free Verification

```powershell
.\analytics-service\.venv\Scripts\python.exe -m compileall -q analytics-service\src analytics-service\tests
.\analytics-service\.venv\Scripts\python.exe -m pytest analytics-service\tests -v
Set-Location backend; npm.cmd run check; npm.cmd run test:unit
```
