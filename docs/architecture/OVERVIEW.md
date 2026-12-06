# WorkSphere System Architecture Overview (A15)

WorkSphere is a security-first multi-tenant SaaS platform separating presentation, business API routing, credential isolation, database Row-Level Security, analytics computation, and asynchronous background processing.

## 1. Service Topology & Trust Boundaries

```mermaid
flowchart LR
  Browser["Browser (Next.js App Router)"] -->|"/api/v1/* (Cookie + Origin)"| Web["Frontend Server (frontend/)"]
  Web -->|"Exact Origin Rewrite"| Api["Business API Gateway (backend/src/app.js)"]
  Api -->|"Trusted IP + X-WorkSphere-Client-IP"| Auth["Isolated Auth Service (backend/src/auth-service/)"]
  Api -->|"Signed HMAC Context + session_token_hash"| Analytics["FastAPI Analytics (analytics-service/)"]
  Api -->|"withTenantContext (worksphere_app)"| Pg["PostgreSQL 17 (FORCE RLS)"]
  Auth -->|"Security-Definer Auth Helpers (worksphere_authn)"| Pg
  Analytics -->|"BEGIN READ ONLY + session_token_hash"| Pg
  Analytics -->|"SET NX EX Nonce Replay"| Redis["Redis 7 (Pending Live Provisioning)"]
  Api -->|"Post-Commit Events"| Sse["TenantRealtimeBroker (SSE)"]
  Pg -.->|"notification_outbox (Pending 0010)"| Workers["Background Workers (workers/)"]
```

## 2. Core Architectural & Security Decisions

| Decision | Mechanism | Files |
|---|---|---|
| **Session-Derived Tenant Context** | Every tenant-owned query wraps work in `withTenantContext`, sets `app.current_session_token_hash`, validates `worksphere_auth.is_current_member`, and binds `app.current_organization_id` with PostgreSQL `FORCE ROW LEVEL SECURITY`. | [`backend/src/db/tenant-context.js`](../../backend/src/db/tenant-context.js), [`database/migrations/`](../../database/migrations/) |
| **Credential & Process Isolation** | Auth database credentials and login ticket HMAC keys are restricted to `auth-service` (`worksphere_authn`) and stripped from `business` (`worksphere_app`) via `launch-service.js` and `environment.js`. | [`backend/src/launch-service.js`](../../backend/src/launch-service.js), [`backend/src/config/environment.js`](../../backend/src/config/environment.js) |
| **Zero-Trust Internal Service Hops** | Express signs short-lived HMAC-SHA256 contexts carrying `session_token_hash`, canonical claims, and a 256-bit nonce checked by FastAPI (`hmac.compare_digest` + replay store). | [`backend/src/analytics/signing.js`](../../backend/src/analytics/signing.js), [`analytics-service/src/worksphere_analytics/api/auth.py`](../../analytics-service/src/worksphere_analytics/api/auth.py) |
| **Optimistic Concurrency & Post-Commit Realtime** | Task edits check row `version` under lock (`409 TASK_VERSION_CONFLICT` aborts roll back outbox writes) and publish SSE events strictly inside `onCommitted`. | [`backend/src/tasks/service.js`](../../backend/src/tasks/service.js), [`backend/src/realtime/broker.js`](../../backend/src/realtime/broker.js) |
| **SSRF & Raw-Body Webhook Verification** | Outbound webhooks block non-HTTPS URLs, private/metadata IPs, DNS rebinding, and redirects; inbound webhooks parse raw bytes prior to JSON parsing for constant-time HMAC checks and replay rejection. | [`docs/architecture/INTEGRATIONS.md`](INTEGRATIONS.md) |

## 3. Known Architectural Boundaries Pending Production Infrastructure

- Multi-instance horizontal scaling requires shared Redis stores for rate limiting, nonce/webhook replay protection, SSE Pub/Sub fan-out, and BullMQ job queues.
- A04 refresh-token persistence is planned for migration `0009`; no such migration exists yet.
- Persistent outbound/inbound integration storage requires an approved migration (`0011_tenant_integrations.sql`), and live worker outbox polling requires approved `0010_worker_outbox_access.sql` access.
