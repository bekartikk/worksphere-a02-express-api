# WorkSphere Incident Response Playbooks (A15)

## 1. Severity Classification & Immediate Response Targets

| Severity | Examples | Acknowledge | Containment Goal |
|---|---|---|---|
| **SEV-1 (Critical)** | Suspected cross-tenant data exposure, HMAC/session signing key leak, unauthenticated access bypass | Immediate (< 15 min) | Revoke/rotate keys, disable affected route/gateway, preserve audit logs |
| **SEV-2 (High)** | Sustained API 5xx, PostgreSQL connection pool exhaustion, SSE connection leak, SSRF attempt spike | < 30 min | Isolate failing worker/service, tighten rate limits, verify DB health (`/api/v1/health/ready`) |
| **SEV-3 (Medium)** | Dead-letter queue growth (`webhook.delivery` failures), degraded FastAPI analytics timeouts (`504`) | < 4 hours | Inspect dead-letter error codes, verify partner endpoint status, replay safely via idempotency keys |

## 2. Standard Containment Runbooks

### Runbook A — Signing Key or Credential Compromise (`WORKSPHERE_AUTH_TICKET_KEY`, `ANALYTICS_SERVICE_HMAC_KEY`, Integration Secret)
1. Provision a new 32-byte base64url key under a new `key_id` out of band in secret management.
2. Deploy verification support first (both old + new `key_id`), shift signing traffic to the new `key_id`, then remove the compromised `key_id` from active config (`worksphere_auth.login_ticket_keys` or analytics environment).
3. Never rotate or print secret material in application logs, error payloads, or Git commits.

### Runbook B — Database Degradation or Connection Pool Exhaustion
1. Check `GET /api/v1/health` and `GET /api/v1/health/ready` (`503` indicates DB unavailability).
2. Confirm `withTransaction` / `PostgresAnalyticsRepository` rollback paths are cleanly releasing clients without leaked transactions.
3. Verify isolation identity guards (`WORKSPHERE_*` DB target match) before running any diagnostic SQL; never run resets or unapproved migrations in production.

### Runbook C — Webhook Failures & Dead-Letter Backlog
1. Inspect sanitized worker logs (`sanitizeLogRecord`) filtered by `organizationId` and `errorCode` (`SSRF_TARGET_BLOCKED`, `UPSTREAM_HTTP_429`, `WEBHOOK_NETWORK_TIMEOUT`).
2. Confirm no internal SSRF redirect/DNS-rebinding bypass occurred (`SSRF_TARGET_BLOCKED` marks permanent `dead_lettered` with zero retries).
3. Replay resolved transient deliveries cleanly using deterministic `(organizationId, idempotencyKey)` keys.

## 3. Recorded Engineering Postmortems

- [`IR-2026-001`](IR-2026-001-analytics-token-handoff-and-signing-parity.md): Analytics service session identity handoff & cross-language HMAC canonicalization alignment.
- [`IR-2026-002`](IR-2026-002-sse-teardown-deadlock-and-timeout.md): SSE test & stream teardown deadlock resolved via broker `onClose` propagation and deterministic socket cleanup.
