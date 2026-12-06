# Third-Party Integrations & Webhook Security Architecture (A08)

WorkSphere supports tenant-scoped outbound webhooks, signed inbound webhook verification (`worksphere`, `github`, `slack`), and provider adapter boundaries across `backend/` and `workers/`.

## 1. Outbound Webhook Security & SSRF Prevention

- [`backend/src/integrations/security.js`](../../backend/src/integrations/security.js) and [`workers/src/webhook-transport.js`](../../workers/src/webhook-transport.js):
  - Require strict `https:` origins on port `443` without embedded credentials (`username`/`password`).
  - Block loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), link-local and cloud metadata IPs (`169.254.0.0/16`, `fe80::/10`, `metadata.google.internal`), IPv4-mapped IPv6 (`::ffff:*`), single-label hostnames, and `.localhost`/`.local`/`.internal` suffixes.
  - Perform DNS resolution checks (`resolveAndVerifySafeHost`, `assertSafeWebhookDestination`) immediately prior to delivery and send requests with `redirect: "error"` and bounded timeouts (`AbortSignal.timeout(timeoutMs)`).
  - Sign raw JSON bodies with HMAC-SHA256 (`X-WorkSphere-Signature: t=<unix_sec>,v1=<hex>`) and never embed signing secrets in queued job payloads or API responses (`sanitizeIntegrationRecord`).

## 2. Inbound Webhook Verification & Replay Protection

- [`backend/src/routes/integrations.js`](../../backend/src/routes/integrations.js) (`createInboundWebhookRouter`) is mounted before `express.json()` at `/api/v1/integrations/webhooks/:provider/:organizationId` using `express.raw({ type: "*/*", limit: "256kb" })` so exact raw request bytes are hashed:
  - `worksphere`: `verifyWorkSphereWebhookSignature` (`X-WorkSphere-Signature`, `300s` replay window, `X-WorkSphere-Delivery`).
  - `github`: `verifyGitHubWebhookSignature` (`X-Hub-Signature-256`, constant-time `timingSafeEqual`, `X-GitHub-Delivery`).
  - `slack`: `verifySlackWebhookSignature` (`X-Slack-Signature`, `X-Slack-Request-Timestamp` `300s` replay window, `v0:<timestamp>:<body>`).
- Duplicate deliveries return `409 DUPLICATE_DELIVERY` via the replay ledger (`InMemoryWebhookReplayStore` in DB-free tests). Body-level tenant ID spoofing returns `403 CROSS_TENANT_FORBIDDEN`.

## 3. Tenant Integration Management Endpoints

- `GET /api/v1/organizations/:organizationId/integrations`
- `POST /api/v1/organizations/:organizationId/integrations/webhooks`
- `POST /api/v1/organizations/:organizationId/integrations/webhooks/:integrationId/test`
- `DELETE /api/v1/organizations/:organizationId/integrations/:integrationId`

All management routes enforce cookie session authentication, `withOrganizationContext` membership verification, `owner | admin` RBAC (`403 FORBIDDEN` for `manager`/`member`), origin guards on state changes, and fail closed (`503 INTEGRATIONS_UNAVAILABLE`) when persistent storage is not provisioned.

## 4. Production Prerequisites (Why A08 is Marked Partial)

The current suite validates security invariants and contracts with injected in-memory test adapters (`InMemoryIntegrationStore`, `InMemoryWebhookReplayStore`, `InMemoryEmailAdapter`) and mocked fetch/DNS callbacks:

1. **PostgreSQL Persistence (`0011_tenant_integrations.sql`):** Persistent tenant integration configs and envelope/KMS-encrypted signing secrets under `FORCE ROW LEVEL SECURITY` remain unprovisioned.
2. **Distributed Replay Store & Outbound Proxy:** Multi-instance replay prevention requires shared Redis (`SET NX EX`) or PostgreSQL unique constraints, plus live external provider accounts/credentials (SMTP, Slack app, GitHub App/webhooks).
