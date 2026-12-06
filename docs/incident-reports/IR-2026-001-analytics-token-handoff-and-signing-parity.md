# Incident Report IR-2026-001: Express-to-FastAPI Session Handoff & HMAC Canonicalization

- **Date:** 2026-12-04
- **Severity:** SEV-2 (Internal pre-release security gate)
- **Status:** Resolved & regression-tested (DB-free unit & parity suites)

## 1. Summary

During pre-release security verification of Assessment A06, review of the Express-to-FastAPI analytics boundary identified two integration risks before live deployment:
1. PostgreSQL tenant RLS verification (`worksphere_auth.is_current_member`) required `app.current_session_token_hash` inside the FastAPI analytics database transaction, which was not yet forwarded server-side from Express.
2. Node.js (`signAnalyticsServiceContext`) and Python (`verify_service_context_token`) required guaranteed byte-for-byte canonical JSON key serialization across upgrades.

## 2. Root Cause

- FastAPI analytics originally verified `organization_id`, `actor_user_id`, and `role` claims without carrying the SHA-256 `session_token_hash` digest inside the signed HMAC token.
- Client requests cannot supply session hashes directly because untrusted client headers/query strings can be spoofed.

## 3. Resolution & Verification

- Added required `session_token_hash` (64 lowercase hex digest) to Express `signAnalyticsServiceContext` ([`backend/src/analytics/signing.js`](../../backend/src/analytics/signing.js)), rejected client-supplied `X-Session-Token-Hash` headers (`403 CROSS_TENANT_FORBIDDEN`), and validated/propagated it in FastAPI (`PostgresAnalyticsRepository.fetch_organization_snapshot`) under `BEGIN READ ONLY` + `ROLLBACK`.
- Added shared non-secret cross-language interoperability fixture [`tests/fixtures/analytics-signing-parity.fixture.json`](../../tests/fixtures/analytics-signing-parity.fixture.json) tested in [`analytics-service/tests/test_cross_language_signing.py`](../../analytics-service/tests/test_cross_language_signing.py) and [`backend/test/unit/analytics-integration.test.js`](../../backend/test/unit/analytics-integration.test.js).

## 4. Follow-Up Action Items

- Provision Redis 7 + PostgreSQL `psycopg` / `redis` packages and validate live FastAPI `0006` DB queries during deployment readiness (A14).
