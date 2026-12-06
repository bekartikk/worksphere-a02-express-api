## Summary

Describe the problem solved or feature implemented and reference the relevant Assessment ID (`A01`–`A15`) or issue number.

## Changes

- Scope (`frontend/`, `backend/`, `analytics-service/`, `workers/`, `database/`, `infrastructure/`, `docs/`):

## Security & Tenant Isolation Checklist

- [ ] Tenant-owned reads/writes derive identity strictly from authenticated session digests (`app.current_session_token_hash`) and verified membership (`withTenantContext`).
- [ ] Client-supplied user IDs, roles, session hashes, or organization overrides are rejected/ignored as identity proof.
- [ ] PostgreSQL changes preserve `FORCE ROW LEVEL SECURITY` and least-privilege role separation (`worksphere_app`, `worksphere_authn`, `worksphere_migrator`).
- [ ] Zero `.env` files, keys, credentials, session tokens, or HMAC secrets are included in code, logs, fixtures, or docs.
- [ ] External integrations/URLs enforce HTTPS, SSRF checks, HMAC signature verification, and bounded timeouts.

## Verification Evidence

State the exact commands executed after the final edit, including counts and whether tests were DB-free/mocked vs live PostgreSQL/Redis:

- [ ] Unit / static checks passed (`npm.cmd run check`, `npm.cmd run test:unit`, `pytest`, etc.)
- [ ] `git diff --check` clean
- [ ] `docs/ASSESSMENT_TRACKER.md` updated honestly (mocked vs live boundaries documented)
