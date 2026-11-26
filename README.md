# WorkSphere

Multi-tenant SaaS platform for organizations to plan projects, assign work, collaborate, automate workflows, track delivery, and analyze team performance.

> **Status:** Initial repository scaffold and development foundation. Authentication, project/task workflows, and production deployment are not implemented yet.

## Stack

- Frontend: Next.js, React, TypeScript
- API: Node.js, Express
- Database: PostgreSQL
- Background infrastructure: Redis (local service provisioned)
- Analytics: Python, FastAPI (planned)

## Repository layout

- `frontend/` — Next.js application
- `backend/` — Express API
- `database/migrations/` — PostgreSQL migrations
- `analytics-service/` — future FastAPI analytics service
- `workers/` — future background workers
- `tests/` — cross-service and security tests
- `docs/` — architecture and assessment documentation

## Run locally

Requirements: Node.js 20+, npm, and Docker Desktop.

1. Start PostgreSQL and Redis:
   ```bash
   docker compose up -d
   ```
2. Start the API:
   ```bash
   cd backend
   npm install
   npm run dev
   ```
3. In another terminal, start the web app:
   ```bash
   cd frontend
   npm install
   npm run dev
   ```
4. Open `http://localhost:3000`. API liveness endpoint: `http://localhost:4000/api/v1/health`.

Configure environment variables using the examples in each service. Never commit real credentials.

## Database

The initial migration creates organizations, global user identities, and organization memberships with owner/admin/manager/member roles. The schema is an initial foundation; complete tenant-aware authorization and RLS policy validation are required before using real data.

## Critical tenant-isolation rules

- Determine tenant context from authenticated membership, not from an untrusted client field.
- Scope every tenant-owned query to the verified organization.
- Use PostgreSQL RLS as defense in depth and test it with the application's non-superuser database role.
- Add tests proving Organization A cannot read or modify Organization B's records.

## Assessment work

See [the 15-area assessment tracker](docs/ASSESSMENT_TRACKER.md). Do not mark an assessment complete until implementation, automated tests, documentation, and evidence have been verified.
