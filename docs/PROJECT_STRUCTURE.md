# WorkSphere Repository Structure

WorkSphere is a multi-tenant SaaS platform for organizations to plan projects, assign work, collaborate, automate workflows, track delivery, and analyze team performance.

## Monorepo layout

- `frontend/` — Next.js, React, and TypeScript application using CSS custom properties.
- `backend/` — Node.js and Express REST API.
- `analytics-service/` — Python processing package and FastAPI analytics service.
- `workers/` — background job engine and worker contracts (`workers/`).
- `database/` — PostgreSQL schema, migrations, and seed data.
- `tests/` — cross-service integration, end-to-end, security, and performance tests.
- `docs/` — architecture, database, assessment evidence, and incident reports.
- `infrastructure/docker/` — container and deployment configuration.
- `.github/workflows/` — continuous integration and delivery workflows.
- `postman/` — API collections and environments.

## Architecture principles

1. Enforce tenant isolation on every tenant-owned read and write.
2. Derive tenant context from authenticated membership; never trust a client-supplied organization ID by itself.
3. Apply authorization in the API and PostgreSQL Row-Level Security where appropriate.
4. Validate inputs at service boundaries.
5. Make background jobs idempotent and observable.
6. Test cross-tenant access explicitly.
7. Keep secrets out of source control; use `.env.example` only for variable names and safe local defaults.

## Planned implementation order

1. Repository and service scaffolding.
2. PostgreSQL schema and tenant-aware data access.
3. Authentication, memberships, and role-based authorization.
4. Projects, tasks, milestones, comments, and files.
5. Workflow automation, queues, and notifications.
6. Analytics, audit events, and reporting.
7. Automated testing, documentation, CI, and deployment.

See [the assessment tracker](./ASSESSMENT_TRACKER.md) for the 15 project assessment areas.
