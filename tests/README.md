# WorkSphere Testing Strategy & Cross-Service Suite (A12)

WorkSphere verifies correctness and tenant isolation across a four-tier testing strategy, keeping fast DB-free contract/unit verification clearly separated from live database/browser infrastructure runs.

## 1. Test Tiers

| Tier | Location | Scope & Isolation Mode | Command |
|---|---|---|---|
| **1. Service Unit & Domain Tests** | `backend/test/unit/`, `workers/test/`, `analytics-service/tests/test_processing.py`, `frontend/test/` | Pure domain validation, RBAC rules, password hashing, HMAC signing, aggregation math, backoff/DLQ, zero external DB/Redis | `backend`: `npm.cmd run test:unit`<br>`workers`: `npm.cmd test`<br>`analytics-service`: `pytest`<br>`frontend`: `npm.cmd run test` |
| **2. Cross-Service & Infrastructure Contracts** | `tests/security/`, `tests/unit/`, `tests/fixtures/`, `analytics-service/tests/test_cross_language_signing.py` | Cross-tenant HTTP boundary suite (`Org A` vs `Org B`), Node↔Python HMAC byte parity, Dockerfile/Compose security checks, Git/CI checks | `node --test tests/security/cross-tenant-boundary.test.js tests/unit/*.test.js` |
| **3. Browser UI & E2E Flow** | `frontend/e2e/` | Next.js App Router rendering & interactions backed by local mock API (`frontend/e2e/mock-api-server.mjs`) | `frontend`: `npm.cmd run lint` / `npm.cmd run test:e2e` |
| **4. Live PostgreSQL 17 RLS & Migration Tests (Gated)** | `backend/test/integration/` | Real PostgreSQL `FORCE ROW LEVEL SECURITY` triggers, `0001`–`0008` migrations, session identity isolation, optimistic locking | Gated behind `db:verify-neon-test` / local isolated DB provisioning (`test:postgres`) |

## 2. Security Verification Guarantees

- Every security test explicitly exercises **cross-tenant isolation** (`Org A` cannot read, mutate, delete, stream SSE events from, or spoof `Org B`), unauthenticated rejection (`401`), role-based denials (`403`), SSRF blocking, replay rejection, and sanitized error responses.
- Live PostgreSQL (`0006`–`0008` on controlled test DB), Redis, and cross-service live container runs are never inferred from mocked unit tests and are tracked separately in [`docs/ASSESSMENT_TRACKER.md`](../docs/ASSESSMENT_TRACKER.md).
