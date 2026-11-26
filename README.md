# WorkSphere

**Multi-tenant SaaS project management and workflow automation platform.**

WorkSphere helps organizations plan projects, assign work, collaborate, automate workflows, track delivery, and analyze team performance. Each organization must only be able to access its own users, projects, tasks, files, and reports.

> **Project status:** Repository scaffold created. Product services and features are not implemented yet.

## Planned technology

| Layer | Technology |
|---|---|
| Web application | Next.js, React, TypeScript, Tailwind CSS |
| Core API | Node.js, Express |
| Database | PostgreSQL |
| Analytics service | Python, FastAPI |
| Background jobs | Redis, BullMQ |
| Testing | Jest, Pytest, Playwright |
| Infrastructure | Docker, GitHub Actions |

## Repository layout

```text
frontend/              Next.js web application
backend/               Express REST API
analytics-service/     Python / FastAPI service
workers/               Background jobs and workflow processors
database/              PostgreSQL schema, migrations, and seeds
tests/                 Integration, E2E, security, and performance tests
docs/                  Architecture, assessments, and incident reports
infrastructure/docker/ Container configuration
postman/               API collections and environments
.github/workflows/     CI/CD workflows
```

See [Project Structure](docs/PROJECT_STRUCTURE.md) and [Assessment Tracker](docs/ASSESSMENT_TRACKER.md).

## Core product areas

- Organizations, memberships, invitations, and role-based access
- Projects, milestones, tasks, and subtasks
- Comments, attachments, and activity history
- Workflow automation and background processing
- Notifications and third-party integrations
- Delivery analytics, team reports, and audit logs

## Critical security requirement: tenant isolation

Tenant boundaries are a core product requirement, not an optional feature.

- Resolve organization context from the authenticated user's verified membership.
- Never trust a client-provided organization identifier as authorization.
- Scope every tenant-owned read and write to the active organization.
- Add PostgreSQL Row-Level Security as a database-level defense.
- Test attempts to read, update, and delete another organization's records.

## Local setup

The services are being scaffolded. Setup instructions will be added when runnable service configurations are committed.

1. Install the required runtimes and Docker.
2. Clone this repository.
3. Copy `.env.example` to `.env` and replace local secrets.
4. Follow the setup instructions added to each service directory.

Never commit real credentials or production secrets.

## Development principles

- Small, reviewable commits.
- Validated inputs and explicit authorization.
- Automated tests for critical behavior.
- Idempotent background jobs and safe retries.
- Documentation and evidence for each assessment.
- No feature is marked complete until it is implemented and verified.

## Assessment work

The project is being developed against the 15 areas in the Orion Technical Project Assessments. Progress is tracked in [docs/ASSESSMENT_TRACKER.md](docs/ASSESSMENT_TRACKER.md). A tracker entry is only complete after implementation, tests, documentation, and evidence have been reviewed.
