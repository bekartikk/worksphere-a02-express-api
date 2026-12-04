# WorkSphere database foundation

PostgreSQL is the primary database. Migrations 0001 and 0002 define the initial identity and membership foundation and remain immutable. Their policies are not sufficient by themselves to establish tenant isolation: migration 0002 disables RLS on `organizations`, and its membership insert policy can permit self-enrollment if application authorization is missing. Migration 0004 replaces these policies with session-derived identity and forced row-level security.

## Migration history

The backend migration runner creates `worksphere_meta.schema_migrations` with a version, filename, SHA-256 checksum, and timestamp. It uses a PostgreSQL advisory lock to prevent concurrent runners and records each migration in the same transaction as its SQL. A changed checksum for an applied version stops the run.

The runner needs a separate `MIGRATION_DATABASE_URL` with schema-change privileges. It never uses `DATABASE_URL`, which remains the API connection setting, and accepts loopback PostgreSQL client hosts only. It requires the configured and actual role to be exactly `worksphere_migrator` and checks all prohibited role attributes before acquiring a lock or creating history. It verifies database name, role, PostgreSQL's reported server address and port, and a separately provisioned database comment marker before any migration work. The checks catch ordinary mistakes but cannot prove locality against every SSH local-forwarding scenario: a remote server listening on its own loopback reports loopback, and database comments can be copied. This is not cryptographic or physical machine attestation. Do not run migrations through tunnels or proxies. The runner does not provision the marker or alter roles.

If the WorkSphere tables already exist but have no migration ledger, the runner stops instead of replaying 0001 or 0002. Verify the existing schema and policies before preparing a baseline. Do not infer migration state from a successful health/readiness check.

Migrations 0001 and 0002 contain transaction wrappers. The runner strips only those outer wrappers in memory and owns the transaction, so the migration and its history row commit or roll back together. The SQL files themselves are not rewritten.

## Tenant context and roles

Migration 0004 changes tenant context to a transaction-local session-token digest. The database derives the user from an active, unrevoked session, and the tenant helper verifies membership before setting the requested organization. `app.current_user_id` is not an identity source. Never accept tenant context from request headers or parameters.

The business API must connect as a separate non-owner `worksphere_app` login. Authentication runs in a separate service using `worksphere_authn`; a Next.js same-origin rewrite and backend path gateway keep browser requests on one origin. The runtime roles have no memberships, role/schema creation, or `BYPASSRLS` privileges, and neither owns objects. `worksphere_migrator` remains migration-only and owns protected objects/functions under FORCE RLS. Its fixed `SECURITY DEFINER` functions are still subject to RLS through policies granted only to `worksphere_migrator`.

Migration 0004 validates all three roles, including `rolreplication = false`, rejects unexpected policies, revokes direct membership/session writes, scopes grants, and adds an empty private HMAC-key table plus one-use login-ticket nonces. Ticket key rows require an environment ID, actual database name, and audience composed as `worksphere:<environment-id>:<database-name>`; PostgreSQL checks the configured database name against `current_database()` before session creation. Provision a unique environment ID, signing key, and audience for every database. A copied database can also copy these values, so provisioning must not reuse keys across environments. Missing or mismatched identity data fails closed. The migration does not create/alter roles or provision keys; those require separate administrator action. Authentication tickets use HMAC-SHA-256 and PostgreSQL 17 `pgcrypto.hmac`; no PostgreSQL signature-verification function is assumed.

On 2026-12-04, migrations `0001`–`0008` were applied and checksum-verified on two isolated PostgreSQL 17.12 test databases. Task-management, transaction identity-isolation, and invitation/team service-level integration suites passed against those databases. These results verify the exercised database and service boundaries; they do not establish live Express HTTP-to-PostgreSQL coverage or production readiness. Do not treat this local test evidence as deployment evidence.

The required local instance marker is a database comment with exact value
`worksphere-local-instance:v1:<lowercase-instance-UUID>`. Set it independently
as a local database administrator and configure
`WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID`,
`WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS` (loopback IP), and
`WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT` in the local process environment. The
code does not provision the marker. A database clone can copy comments, so the
separate server-address/port comparison remains mandatory. This combination
does not distinguish every remote SSH loopback-forwarded server from a local
one if the expected marker and database identity were copied. It is not
cryptographic or physical machine attestation; do not run migration or fixture
tests through tunnels or proxies.

## Test strategy

- `npm run test:unit` tests migration checksums, transaction wrapper handling, locking/history decisions with a mock client, transaction rollback/release, tenant context ordering, and CORS parsing without PostgreSQL.
- `npm run test:postgres` runs gated tests against loopback PostgreSQL only. The transaction test confirms a transaction-local setting does not leak on a reused connection. The migration test requires an empty disposable local database and uses a test-only fixture migration to verify locking/history behavior; it does not apply migrations 0001 or 0002.
- `npm run test:postgres:security` is an opt-in suite for registration/login/logout, runtime privileges, unauthorized membership writes, session-backed identity, RLS, cross-organization access, session expiry/revocation, and pooled-connection context cleanup. It first verifies server endpoint, marker, target database/roles, role attributes/ownership, and migration 0004 checksum before fixture writes. It requires an already prepared local database with migration 0004 applied and uses fixture writes; obtain approval before running it.

Docker is not required. PostgreSQL integration testing requires a local PostgreSQL server and a dedicated test database.

## Migration 0007: invitations and teams

`0007_organization_invitations_and_teams.sql` adds organization invitations, teams, team memberships, forced RLS, narrowly scoped runtime grants and fixed-search-path authorization/acceptance functions. It depends on the schema and identity/session helpers from migrations 0001–0006 and is forward-only. The migration runner owns the transaction; the migration has no `BEGIN` or `COMMIT` wrapper. It rejects missing/unsafe WorkSphere roles, role memberships, incompatible 0004 identity policies, missing forced-RLS ownership, existing same-name artifacts, or missing task timestamp helper.

Migrations 0007 and 0008 were applied and checksum-verified as part of the 2026-12-04 isolated PostgreSQL 17.12 validation described above. The business role cannot directly modify organization memberships, cannot read stored invitation token digests, and cannot delete invitations or teams. Invitation acceptance is a narrow function deriving the actor from active session context. These tested constraints do not replace validation in any other environment.

See `backend/README.md` for endpoint contracts and the gated `npm run test:postgres:invitations-teams` prerequisites. Do not point that test at `worksphere_local_test`, production, or Neon.
