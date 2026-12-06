# Background Workers & Realtime Architecture (A07)

WorkSphere separates **durable asynchronous job processing** (`workers/`) from **low-latency tenant-scoped Server-Sent Events (SSE)** (`backend/`). The current implementation provides tested, DB-free domain logic, retry/dead-letter handling, worker lifecycle control, and HTTP SSE isolation alongside explicit production adapters/prerequisites for Redis, BullMQ, and PostgreSQL.

## 1. Worker Package Structure (`workers/src/`)

- [`contracts.js`](src/contracts.js): Strict job definitions (`JOB_TYPES`: `task.notification`, `workflow.action`, `invitation.notification`, `webhook.delivery`), lifecycle states (`JOB_STATES`: `queued`, `processing`, `completed`, `failed`, `dead_lettered`), UUID & idempotency key validation, HTTPS webhook URL enforcement, recursive secret/token key rejection (`JobValidationError`, `PermanentJobError`), and `sanitizeLogRecord`.
- [`retry.js`](src/retry.js): Bounded exponential backoff (`computeBackoffDelayMs`) with optional jitter, plus failure disposition logic (`decideFailureDisposition`) moving jobs to `dead_lettered` when `retryable === false` or `attemptCount >= maxAttempts`.
- [`queue-adapter.js`](src/queue-adapter.js): Queue adapter contract (`BULLMQ_PRODUCTION_REQUIREMENTS`) and test-only `InMemoryQueueAdapter` with per-tenant `(organizationId, idempotencyKey)` deduplication and dead-letter tracking.
- [`handlers.js`](src/handlers.js): Validated dispatchers (`createJobHandlers`, `dispatchValidatedJob`) and `InMemoryNotificationSink` for isolated tests.
- [`worker.js`](src/worker.js): `WorkerRunner` execution loop (`processOne`, `drain`, `start`) and graceful `shutdown({ timeoutMs })` that stops claiming new jobs and awaits in-flight completion.
- [`outbox-bridge.js`](src/outbox-bridge.js): Maps `public.notification_outbox` rows into `task.notification` jobs (`outboxRowToJobDefinition`, `OutboxBridge`) while preserving `(organization_id, idempotency_key)` uniqueness.

## 2. Backend Realtime SSE (`backend/`)

- Endpoint: `GET /api/v1/organizations/:organizationId/events/stream` ([`backend/src/routes/events.js`](../backend/src/routes/events.js)).
- Security & tenant isolation:
  - Requires an authenticated WorkSphere session (`createAuthenticationMiddleware`).
  - Parses `:organizationId` strictly as a canonical UUID (`400 INVALID_REQUEST` otherwise).
  - Rejects conflicting client `organization_id` / `organizationId` query parameters or `X-Organization-Id` headers with `403 CROSS_TENANT_FORBIDDEN`.
  - Verifies active tenant membership via PostgreSQL-backed `withOrganizationContext` + `loadCurrentOrganizationMembership` before opening the SSE stream (`404` for non-members).
- Stream & replay behavior ([`backend/src/realtime/broker.js`](../backend/src/realtime/broker.js)):
  - Sends `text/event-stream; charset=utf-8` with `Cache-Control: no-store, no-transform`, periodic `: ping` heartbeats, and registered `onClose` cleanup callbacks for deterministic shutdown (`broker.closeAll()`).
  - Supports `Last-Event-ID` reconnect replay scoped strictly to the authenticated tenant (`organizationId:*` prefix check).
  - Never emits sensitive keys (`password`, `secret`, `token`, `cookie`, `authorization`, `hmac`, `signing`, `credential`, `key_bytes`, `private`) in SSE payloads.
- Post-commit emission ([`backend/src/tasks/service.js`](../backend/src/tasks/service.js)):
  - Task assignment/status updates and task comments invoke `onCommitted` **only after** `withTenantContext` commits. Stale-version `409 TASK_VERSION_CONFLICT` aborts emit zero SSE events and zero outbox entries.

## 3. Production Prerequisites (Not Yet Provisioned)

The current workspace runs cleanly **without** a live Redis server, BullMQ dependency installation, or worker DB role, and is therefore tracked as **A07 Partial**:

1. **Redis 7+ & BullMQ Packages** (`BULLMQ_PRODUCTION_REQUIREMENTS`):
   - Production requires installing `bullmq` and `ioredis` and running persistent Redis 7+ (`appendonly` enabled) shared across worker processes (`attempts: 5`, exponential backoff `1000ms`, `removeOnFail: false`).
   - Multi-instance API deployments require a shared Redis Pub/Sub adapter behind `TenantRealtimeBroker`; the current in-process broker is single-instance only.
2. **PostgreSQL Outbox Access** (`OUTBOX_PRODUCTION_PREREQUISITES`):
   - Migration `database/migrations/0006_task_management.sql` intentionally revokes all privileges on `public.notification_outbox` from `PUBLIC`, `worksphere_app`, and `worksphere_authn`.
   - Live worker outbox polling requires an approved future migration (`0010_worker_outbox_access.sql`) and dedicated non-superuser role `worksphere_worker` with scoped `EXECUTE` grants on claim/ack/fail helpers or strict RLS without `BYPASSRLS`.

## 4. Verification Commands (DB-Free)

```powershell
# Workers syntax check + unit tests
Set-Location workers
npm.cmd run check
npm.cmd test

# Backend A07 SSE tests + full DB-free backend check & unit suite
Set-Location backend
node --test test/unit/a07-realtime.test.js
npm.cmd run check
npm.cmd run test:unit
```
