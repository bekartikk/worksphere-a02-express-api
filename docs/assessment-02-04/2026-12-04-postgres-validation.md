# Assignments 02–04 PostgreSQL 17 Validation Evidence (2026-12-04)

- **Validation Date:** `2026-12-04`
- **Database Engine & Endpoint:** Local `PostgreSQL 17.12` at `127.0.0.1:5432`
- **Databases Reused & Preserved (Neither Dropped):**
  - Task & Transaction DB: `worksphere_task_test_6e9842fe97e842998b577bb66c37dd5b`
  - Invitation/Team DB: `worksphere_invite_team_test_7c6d57e05e1c420fa1de5ae24a61f24b`
- **Database Roles Verified / Used:**
  - `postgres` — pre-flight server/role audit, ACL configuration, and marker verification
  - `worksphere_migrator` — applied & checksum-verified migrations `0001`–`0008`, `FORCE ROW LEVEL SECURITY` ownership, and fixture setup/cleanup
  - `worksphere_app` — least-privilege runtime role (`CONNECT`, schema `public` `USAGE`, no `CREATE`/`TEMPORARY`/memberships/`BYPASSRLS`) executing all three integration suites via `withTenantContext` and `withTransaction`
  - `worksphere_authn` — verified restricted role attributes, zero memberships, `CONNECT`, and `public` `USAGE` (`worksphere_authn` live login/registration RPCs were **not** exercised in this 3-suite run)
- **Migration Range Applied & Verified on Both Databases:** `0001`–`0008` (`worksphere_meta.schema_migrations` migration names and SHA-256 checksum prefixes matched across both isolated databases; `FORCE ROW LEVEL SECURITY` confirmed enabled on all `public` tables):
  - `0001_identity_and_tenants.sql`
  - `0002_membership_access_policies.sql`
  - `0003_global_user_sessions.sql`
  - `0004_secure_runtime_access.sql`
  - `0005_organization_discovery_platform_admin.sql`
  - `0006_task_management.sql`
  - `0007_organization_invitations_and_teams.sql`
  - `0008_fix_accept_invitation_returning.sql`

---

## 1. Executed PostgreSQL Integration Suites (2026-12-04)

| Suite / Command | Test File & Exact Test Name | Target Database | Runtime Role | Pass / Fail | Exit Code |
|---|---|---|---|---|---|
| `npm.cmd run test:postgres:tasks` | [`backend/test/integration/task-management.integration.test.js`](../../backend/test/integration/task-management.integration.test.js) — `"task management enforces tenant, field, version, cycle, activity, and outbox boundaries"` | `worksphere_task_test_6e9842fe97e842998b577bb66c37dd5b` | `worksphere_app` (runtime), `worksphere_migrator` (audit/fixtures) | **1 passed, 0 failed** | `0` |
| `node --test test/integration/transactions.integration.test.js` | [`backend/test/integration/transactions.integration.test.js`](../../backend/test/integration/transactions.integration.test.js) — `"transaction-local identity settings do not survive pooled connection reuse"` | `worksphere_task_test_6e9842fe97e842998b577bb66c37dd5b` | `worksphere_app` | **1 passed, 0 failed** | `0` |
| `npm.cmd run test:postgres:invitations-teams` | [`backend/test/integration/invitations-teams.integration.test.js`](../../backend/test/integration/invitations-teams.integration.test.js) — `"invitations and teams enforce roles, tenant boundaries, token privacy, and lifecycle"` | `worksphere_invite_team_test_7c6d57e05e1c420fa1de5ae24a61f24b` | `worksphere_app` (runtime), `worksphere_migrator` (audit/fixtures) | **1 passed, 0 failed** | `0` |

Both isolated test databases passed database identity, marker, schema, and `FORCE ROW LEVEL SECURITY` checks and were preserved after the run.

---

## 2. Verified PostgreSQL Behavior vs. Remaining Untested / Unimplemented Requirements

### Verified by the 2026-12-04 PostgreSQL 17.12 Run

- **A03 (PostgreSQL Data Model):** Clean forward application and checksum consistency of migrations `0001`–`0008` on PostgreSQL `17.12`, three-role separation (`worksphere_migrator`, `worksphere_app`, `worksphere_authn`) with zero memberships, `FORCE ROW LEVEL SECURITY` on all `public` tables, `0006` task/milestone/project triggers/FKs (`tasks_assignee_membership_fk`, `tasks_active_milestone`, `task_activity`, `notification_outbox` trigger/privileges), and `0007`–`0008` invitation/team constraints and `accept_organization_invitation` function fix.
- **A02 / A04 (Service-to-PostgreSQL & Tenant/Role Isolation):** Session-digest tenant binding (`withTenantContext`), pooled `SET LOCAL` non-leakage across connection reuse (`transactions.integration.test.js`), project/milestone/task RBAC, optimistic `version` locking, parent-child cycle defense, `worksphere_app` inability to write `organization_memberships` or `teams` directly (`42501`) or read `organization_invitations.token_digest`, single-use `accept_organization_invitation` email/expiry/revocation enforcement, owner-only vs admin invitation boundaries, and manager/member team RBAC.

### Remaining Untested Requirements & A02–A04 Gaps (Why A02, A03, and A04 Remain `PARTIAL`)

1. **No Live Express HTTP-to-PostgreSQL Execution for A02/A04 Feature Routes:** `task-management.integration.test.js` and `invitations-teams.integration.test.js` invoke service modules (`src/projects/service.js`, `src/tasks/service.js`, `src/invitations/service.js`, `src/teams/service.js`, `src/organizations/members.js`) directly against PostgreSQL pools. End-to-end HTTP requests through `backend/src/app.js` and `src/routes/{organizations,projects,tasks,invitations,teams,organization-members,analytics,events,integrations}.js` backed by live PostgreSQL `0008` and browser session cookies remain untested (prior 2026-12-01 live browser/HTTP checks covered `/api/v1/auth/*` on `worksphere_local_test` only).
2. **`security.integration.test.js` & `worksphere_authn` Live Auth Not Re-Run on `0008`:** Neither `npm.cmd run test:postgres:security` (`worksphere_authn` login tickets, `register_user`, `lookup_user_for_login`, `authenticate_session`, `revoke_session`, `platform_admin_grants` / `0005` discovery) nor `backend/test/integration/migrations.integration.test.js` (`WORKSPHERE_MIGRATION_TEST_URL` fresh-DB probe) was executed in this 3-suite run (`worksphere_local_test` itself remains at `0001`–`0005`).
3. **Unimplemented / Deferred A02 API Features:** Self-service organization creation (`POST /api/v1/organizations`) and membership mutation HTTP endpoints, file attachment storage/routes, comment edit/delete, and task/project hard-delete routes are not implemented.
4. **Pending Downstream Migrations (`0009`, `0010`):** `0009_worker_outbox_access.sql` (`worksphere_worker` outbox polling role for A07) and `0010_tenant_integrations.sql` (persistent tenant webhook/integration configuration for A08) remain unauthored/unapplied.
5. **Distributed Auth Rate Limiting & Cross-Service Runtime:** `auth-service` rate limiting remains in-memory per process pending shared Redis 7 backing (A04), and cross-service live PostgreSQL + Redis + FastAPI + Worker + Frontend E2E remains pending.
