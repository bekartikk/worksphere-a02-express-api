# WorkSphere Developer Runbook

This guide covers local setup, service startup order, health checks, and database-free verification commands for WorkSphere.

## 1. Runtime Requirements

- **Node.js:** `22.x` (`npm.cmd` on Windows PowerShell when execution policy restricts `npm`)
- **Python:** `3.11+` (with `analytics-service\.venv` for FastAPI + pytest)
- **PostgreSQL:** `17` (only needed for database migrations or gated PostgreSQL integration suites)
- **Redis:** `7` (optional locally unless testing live distributed worker queues/replay stores)

## 2. Environment Variable Reference (Names Only)

Never commit `.env*` files or share credentials between the Business API (`worksphere_app`), Auth Service (`worksphere_authn`), and Migration Runner (`worksphere_migrator`).

- **Business API (`backend/`):** `NODE_ENV`, `API_PORT`, `DATABASE_URL`, `CORS_ORIGINS` / `CORS_ORIGIN`, `AUTH_SERVICE_ORIGIN`, `WORKSPHERE_TRUSTED_PROXY_ADDRESSES`, `ANALYTICS_SERVICE_ORIGIN`, `ANALYTICS_SERVICE_HMAC_KEY`, `ANALYTICS_SERVICE_HMAC_KEY_ID`, `ANALYTICS_SERVICE_TIMEOUT_MS`
- **Isolated Auth Service (`backend/`):** `NODE_ENV`, `AUTH_API_PORT`, `WORKSPHERE_AUTH_DATABASE_URL`, `WORKSPHERE_AUTH_TICKET_KEY`, `WORKSPHERE_AUTH_TICKET_KEY_ID`, `WORKSPHERE_AUTH_TICKET_AUDIENCE`, `WORKSPHERE_AUTH_ENVIRONMENT_ID`, `WORKSPHERE_AUTH_EXPECTED_DATABASE`, `WORKSPHERE_AUTH_BIND_ADDRESS`, `WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES`
- **Frontend (`frontend/`):** `WORKSPHERE_API_ORIGIN` (default `http://127.0.0.1:4000`), `NEXT_PUBLIC_*` (only non-secret flags)
- **Analytics Service (`analytics-service/`):** `WORKSPHERE_ANALYTICS_HMAC_KEY`, `WORKSPHERE_ANALYTICS_HMAC_KEY_ID`, `WORKSPHERE_ANALYTICS_ISSUER`, `WORKSPHERE_ANALYTICS_AUDIENCE`, `WORKSPHERE_ANALYTICS_DATABASE_URL`, `WORKSPHERE_ANALYTICS_REDIS_URL`

## 3. Local Startup Order & Health Checks

1. **Isolated Auth Service:** `Set-Location backend; $env:NODE_ENV = "development"; npm.cmd run dev:auth`
2. **Business API Gateway:** `Set-Location backend; $env:NODE_ENV = "development"; npm.cmd run dev`
   - Health check: `GET http://127.0.0.1:4000/api/v1/health` (`200`) and `GET http://127.0.0.1:4000/api/v1/health/ready` (`200` when PostgreSQL `worksphere_app` is reachable)
3. **FastAPI Analytics Service (optional):** `Set-Location analytics-service; .\.venv\Scripts\python.exe -m worksphere_analytics.api.main`
4. **Next.js Frontend:** `Set-Location frontend; npm.cmd run dev`

## 4. Database-Free Verification Commands

```powershell
# Backend syntax checks and DB-free unit/contract tests
Set-Location backend
npm.cmd run check
npm.cmd run test:unit
node --test test/unit/organizations.test.js test/unit/a02-a06-contracts.test.js

# Frontend lint and DB-free unit tests
Set-Location frontend
npm.cmd run lint
npm.cmd test

# Python analytics tests
Set-Location analytics-service
.\.venv\Scripts\python.exe -m pytest

# Workers tests
Set-Location workers
npm.cmd run check
npm.cmd test
```

## 5. Safe Troubleshooting & Known Limitations

- **`Error: Set NODE_ENV explicitly to development, test, or production.`**: Set `$env:NODE_ENV = "test"` (or `"development"`).
- **`test requires an explicit CORS_ORIGINS or CORS_ORIGIN allowlist.`**: Set `$env:CORS_ORIGIN = "http://127.0.0.1:3100"` when running with `NODE_ENV=test`.
- **`Business API received authentication-only environment settings`**: Clear `WORKSPHERE_AUTH_*` / `WORKSPHERE_TEST_AUTH_*` from the Business API shell session.
- **Known limitations:** Live multi-container Docker/Redis/PostgreSQL E2E and production deployment (**A14: BLOCKED**) remain pending.
