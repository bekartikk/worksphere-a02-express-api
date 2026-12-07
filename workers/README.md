# Background Workers & Realtime Architecture (A07)

WorkSphere separates **durable asynchronous job processing** (`workers/`) from **low-latency tenant-scoped Server-Sent Events (SSE)** (`backend/`). The current implementation provides tested, DB-free domain logic, retry/dead-letter handling, worker lifecycle control, and HTTP SSE isolation alongside explicit production adapters/prerequisites for Redis, BullMQ, and PostgreSQL.

## 1. Worker Package Structure (`workers/src/`)

- [`contracts.js`](src/contracts.js): Strict job definitions (`JOB_TYPES`: `task.notification`, `workflow.action`, `invitation.notification`, `webhook.delivery`), lifecycle states (`JOB_STATES`: `queued`, `processing`, `completed`, `failed`, `dead_lettered`), UUID & idempotency key validation, HTTPS webhook URL enforcement, recursive secret/token key rejection (`JobValidationError`, `PermanentJobError`), and `sanitizeLogRecord`.
- [`retry.js`](src/retry.js): Bounded exponential backoff (`computeBackoffDelayMs`) with optional jitter, plus failure disposition logic (`decideFailureDisposition`) moving jobs to `dead_lettered` when `retryable === false` or `attemptCount >= maxAttempts`.
- [`queue-adapter.js`](src/queue-adapter.js): Queue adapter contract (`BULLMQ_PRODUCTION_REQUIREMENTS`) and test-only `InMemoryQueueAdapter` with per-tenant `(organizationId, idempotencyKey)` deduplication and dead-letter tracking.
- [`bullmq-queue-adapter.js`](src/bullmq-queue-adapter.js): Production `BullMqQueueAdapter` backed by `bullmq` and `ioredis` (`attempts: 5`, exponential backoff, `removeOnFail: false`, tenant-scoped job IDs, and clean `close()`).
- [`handlers.js`](src/handlers.js): Validated dispatchers (`createJobHandlers`, `dispatchValidatedJob`, `getHandlerReadiness`) with bounded `timeoutMs` (`50..60000`, default `10000`) and fail-closed `retryable: true` unavailability errors when external notification, invitation, workflow, or webhook transports are not provisioned. `InMemoryNotificationSink` is for isolated tests only.
- [`worker.js`](src/worker.js): `WorkerRunner` execution loop (`processOne`, `drain`, `start`) and graceful `shutdown({ timeoutMs })` that stops claiming new jobs and awaits in-flight completion.
- [`outbox-bridge.js`](src/outbox-bridge.js): Maps `public.notification_outbox` rows into `task.notification` jobs (`outboxRowToJobDefinition`, `OutboxBridge`) while preserving `(organization_id, idempotency_key)` uniqueness.

- [`outbox-runner.js`](src/outbox-runner.js): `OutboxWorkerService` orchestrator coordinating `reclaimStaleClaims`, `OutboxBridge.forwardBatch`, `WorkerRunner.drain`, non-overlapping polling, sanitized structured logs, and graceful `shutdown({ timeoutMs })`.
- [`postgres-outbox-store.js`](src/postgres-outbox-store.js): Scoped PostgreSQL outbox store calling `public.claim_notification_outbox`, `mark_outbox_delivered`, `mark_outbox_retry`, `mark_outbox_dead_letter`, and `mark_outbox_ack_error` (`0010`).
- [`postgres-maintenance-store.js`](src/postgres-maintenance-store.js): Scoped PostgreSQL maintenance store calling `worksphere_rate_limit.prune_expired_rate_limits` (`0016`) and fail-closed `public.claim_attachment_cleanup` / `complete_attachment_cleanup` / `retry_attachment_cleanup` (`0015`) when an attachment storage adapter is configured.
- [`preflight.js`](src/preflight.js): Safe read-only live-integration preflight (`npm run preflight`) verifying `worksphere_worker` role identity, `0006`/`0010`/`0015`/`0016` `pg_catalog` contracts/privileges, and Redis `PING` + `INFO`/`CONFIG` durability metadata without claiming rows or enqueueing jobs.
- [`runtime.js`](src/runtime.js): `loadWorkerRuntimeConfig`, `buildPostgresOutboxStore`, and `createWorkerRuntime` entrypoint (`npm start`) enforcing fail-closed production startup checks.
- [`webhook-transport.js`](src/webhook-transport.js): Signed outbound HTTPS webhook delivery with SSRF/DNS-rebinding protection.

## 2. Delivery, Retry & Timeout Semantics

- **At-least-once delivery:** Worker delivery is **at-least-once, not exactly-once**. A worker crash, network interruption, or handler timeout can leave downstream state uncertain, and a retry may re-execute an operation.
- **BullMQ failed-job retention is not a separate DLQ:** Retained failed jobs (`removeOnFail: false`) remain in BullMQ's own failed-job set in Redis rather than moving to a separate dead-letter queue. A dedicated DLQ requires an explicitly provisioned queue/consumer and forwarding policy; `InMemoryQueueAdapter`'s `dead_lettered` state is test-only behavior. Permanent errors (`retryable === false`) are wrapped in BullMQ `UnrecoverableError` to skip retries immediately.
- **Cooperative `AbortSignal` cancellation:** Handler timeouts abort an `AbortSignal` (`{ signal }`) and request cooperative cancellation; they do not forcibly kill arbitrary external provider work or non-signal-aware SDK calls. `createSignedWebhookSender` honors `{ signal }` to abort in-flight HTTPS requests, whereas an external operation that ignores `AbortSignal` may continue running in the background after timeout (`cancellationRequested: true`, `outcomeUncertain: true`).
- **Late completion & duplicate side-effect risk:** A late resolution or rejection after `timeoutMs` never acknowledges the timed-out attempt (in either `WorkerRunner` or `createBullMqWorker`) and does not raise unhandled promise rejections, while retries preserve the original `idempotencyKey`. However, because work that ignored cancellation may still finish downstream, late completion combined with retry can cause duplicate side effects unless the downstream provider implements durable idempotency keyed on the original `(organizationId, idempotencyKey)` identity.
- **Invitation receipt authenticity:** `validateInvitationDeliveryReceipt` verifies structural confirmation (`delivered === true || queuedEmail === true`), a non-empty `receiptId`/`deliveryId`, a concrete non-test `provider` identifier (rejecting `in-memory`/`fake`/`mock`/`noop`/`stub`), and exact binding to `organizationId`, `invitationId`, and `idempotencyKey`, rejecting mismatches with `INVITATION_DELIVERY_REJECTED`. Even with structural binding, a receipt ID is trustworthy only when it represents genuine durable acceptance from a real dispatcher; the default runtime in [`runtime.js`](src/runtime.js) configures no invitation dispatcher, so invitation delivery remains unavailable and fails closed (`INVITATION_DELIVERY_UNAVAILABLE`).

## 3. Backend Realtime SSE (`backend/`)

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

## 4. Production Prerequisites (Not Yet Provisioned)

The current workspace declares and installs `pg`, `bullmq`, and `ioredis` in `workers/package.json` and `workers/package-lock.json`, **but** runs without a live Redis 7 server, live `worksphere_worker` PostgreSQL instance, or provisioned email/workflow providers, and is therefore tracked as **A07 Partial**:

1. **Live Redis 7+ Server** (`BULLMQ_PRODUCTION_REQUIREMENTS`):
   - Production requires a running persistent Redis 7+ (`appendonly` enabled) instance shared across worker processes (`BullMqQueueAdapter` and `createBullMqWorker` are implemented and unit-tested with injected `bullmq`/`ioredis` doubles, not yet against a live Redis server).
   - Multi-instance API deployments require a shared Redis Pub/Sub adapter behind `TenantRealtimeBroker`; the current in-process broker is single-instance only.
2. **PostgreSQL Outbox Access** (`OUTBOX_PRODUCTION_PREREQUISITES`):
   - Migration `database/migrations/0010_worker_outbox_access.sql` defines `worksphere_worker` and the 5 scoped `SECURITY DEFINER` outbox functions (validated on an isolated PostgreSQL `17.12` cluster; pending application on production/demo Neon).
3. **Business Handler Transports (Disabled at ₹0 without External Providers):**
   - `task.notification`, `invitation.notification`, `workflow.action`, and `webhook.delivery` never fake `completed` or `executed: true` when unconfigured: they fail closed with `retryable: true` (`NOTIFICATION_SINK_UNAVAILABLE`, `INVITATION_DELIVERY_UNAVAILABLE`, `WORKFLOW_EXECUTOR_UNAVAILABLE`, `WEBHOOK_TRANSPORT_UNAVAILABLE`) until a real transport/executor is wired.

## 5. Startup, Environment Variables & Failure Behavior

- Startup command: `Set-Location workers; npm start` (`node src/runtime.js`).
- Required env var **NAMES**: `WORKSPHERE_WORKER_ENV` (`development` | `test` | `production`), and in `production`: `WORKSPHERE_WORKER_DATABASE_URL` (`worksphere_worker`) + `WORKSPHERE_WORKER_REDIS_URL` (`redis://`/`rediss://`) alongside `pg`, `bullmq`, and `ioredis`.
- PostgreSQL pools always use `rejectUnauthorized: true` and set TLS `servername` from the database URL hostname. Set `WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH` to an absolute, readable CA bundle path when the provider CA is not in Node.js's trusted root set. If unset, Node.js's default trusted roots are used; certificate validation remains enabled. Container deployments must mount a custom CA bundle read-only at the configured in-container path.
- Database URLs containing any `ssl*` query parameter are rejected. TLS options are supplied separately to `pg`, so `sslmode=disable`, `require`, `prefer`, or other URL flags cannot override certificate verification. A CA path that is relative, missing, unreadable, or empty fails closed.
- Optional env var **NAMES**: `WORKSPHERE_WORKER_POLL_INTERVAL_MS` (`50`–`60000`, default `1000`), `WORKSPHERE_WORKER_BATCH_LIMIT` (`1`–`500`, default `25`), `WORKSPHERE_WORKER_LEASE_SECONDS` (`5`–`3600`, default `60`), `WORKSPHERE_WORKER_ALLOW_INMEMORY` (`1` permitted only when `WORKSPHERE_WORKER_ENV=test`).
- Failure behavior: fails closed on startup (`WorkerConfigurationError`) when required URLs, `pg`, or durable `QueueAdapter` are absent in production, never falling back to `InMemoryQueueAdapter`.

## 6. Verification & Safe Live-Preflight Commands

```powershell
# Workers syntax check + unit tests (DB-free)
Set-Location workers
npm.cmd run check
npm.cmd test

# Safe read-only live preflight (verifies env, worksphere_worker role, PostgreSQL 0006/0010/0015/0016 catalog & privileges, Redis PING & read-only INFO/CONFIG version/AOF inspection without claiming outbox rows or enqueueing jobs)
# Do NOT run `npm start` during preflight against a live DB.
npm.cmd run preflight
```
