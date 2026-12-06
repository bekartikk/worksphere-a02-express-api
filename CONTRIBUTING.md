# Contributing to WorkSphere

WorkSphere uses structured Git workflows matching the multi-service security architecture across `frontend/`, `backend/`, `analytics-service/`, `workers/`, and `database/`.

## 1. Branch & Commit Conventions

- **Branch naming:** `feat/<scope>-<short-slug>`, `fix/<scope>-<short-slug>`, `security/<short-slug>`, `docs/<short-slug>`, `ci/<short-slug>`.
- **Commit format:** Conventional Commits (`<type>(<scope>): <summary>`), matching repository history (e.g., `feat(web): ...`, `fix(db): ...`, `chore(api): ...`):
  - Types: `feat`, `fix`, `security`, `chore`, `docs`, `test`, `ci`, `refactor`.
  - Scopes: `web`, `api`, `auth`, `analytics`, `workers`, `db`, `docker`, `ci`, `docs`.

## 2. Pull Request & Review Gates

1. Never commit `.env*` files, signing keys, database credentials, session cookies, or unapproved migration snapshots.
2. Complete every check in [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md).
3. Run service syntax checks and unit tests after the final edit (`npm run check`, `npm run test:unit`, `pytest`) plus `git diff --check`.
4. Clearly separate DB-free mock/unit verification from live PostgreSQL RLS, Redis, and production deployment verification in `docs/ASSESSMENT_TRACKER.md`.

## 3. Approval-Gated Operations

Explicit project maintainer approval is required before:

- Running database migrations or modifying PostgreSQL roles (`worksphere_migrator`, `worksphere_app`, `worksphere_authn`).
- Installing or upgrading runtime packages across `frontend/`, `backend/`, `analytics-service/`, or `workers/`.
- Merging PRs or pushing release tags to production environments.
