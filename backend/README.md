# WorkSphere API

The backend provides health endpoints, a business API gateway, isolated authentication service, organization discovery and creation, platform status, invitations, restricted roster and role management, teams, projects, milestones, tasks, comments, activity, scanner-gated attachment routes (`0015`–`0016`, fail-closed by default), analytics proxy, SSE, and webhook routes. Live malware scanner integration, private persistent attachment storage, live Redis/BullMQ outbox delivery, and full deployed integration verification remain incomplete. Historical 2026-12-04 PostgreSQL evidence includes service-level tasks, transaction and invitations/teams tests (1/1 each) on migrations 0001–0008 plus a02-http-postgres.integration.test.js (1/1) for selected local Express HTTP/PostgreSQL routes; Stage 2 reported 0001–0014 and a02-org-management.integration.test.js 1/1; and on 2026-12-07 migrations 0001–0016 passed on an isolated disposable PostgreSQL 17.12 cluster. These are scoped local results, not deployed or browser-wide verification.

## Implemented API route groups

Mounted in [`src/app.js`](src/app.js) (business API gateway) and [`src/auth-service/app.js`](src/auth-service/app.js) (isolated authentication service):

- `GET /api/v1`, `GET /api/v1/health`, `GET /api/v1/health/ready` (`src/routes/health.js`)
- `/api/v1/auth/*` gateway proxy (`src/gateway/auth-proxy.js` -> `src/routes/auth.js`: `register`, `login`, `logout`, `me`)
- GET/POST /api/v1/organizations (src/routes/organizations.js) and GET /api/v1/platform/me (src/routes/platform.js)
- `/api/v1/organizations/:organizationId/projects` and milestones (`src/routes/projects.js`)
- `/api/v1/organizations/:organizationId` task, comment, and activity routes (`src/routes/tasks.js`)
- GET /api/v1/organizations/:organizationId/members and PATCH/DELETE /api/v1/organizations/:organizationId/members/:userId (src/routes/organization-members.js), invitation routes (src/routes/invitations.js), and team routes (src/routes/teams.js)
- `/api/v1/organizations/:organizationId/analytics/{overview,projects,workloads,throughput}` (`src/routes/analytics.js`)
- `/api/v1/organizations/:organizationId/events/stream` SSE realtime updates (`src/routes/events.js`)
- `/api/v1/organizations/:organizationId/attachments` and `/api/v1/organizations/:organizationId/{projects,tasks}/:resourceId/attachments` (`src/routes/attachments.js`, fail-closed without a live malware scanner)

## Local development

Requirements: Node.js 20+ and npm. Docker is optional and is not required to run the unit tests or API. A local PostgreSQL installation is needed only for the PostgreSQL integration tests or local migrations.

```powershell
cd backend
npm install
$env:NODE_ENV = "development"
npm run dev
```

The supported `npm run dev` and `npm start` launchers create an allowlisted
business child environment. `npm run dev:auth` and `npm run start:auth` create a
separate auth child environment. The business process rejects inherited
auth-only settings; do not launch `src/server.js` directly with a shared
environment. Inject `DATABASE_URL` only into the business service. Inject
`WORKSPHERE_AUTH_DATABASE_URL` and `WORKSPHERE_AUTH_TICKET_KEY` only into the
auth service through separate scoped secret-manager assignments. Do not place
either service's credentials in a shared dotenv file or common child process
environment. The launcher supervisor may receive deployment configuration,
but filters credentials before starting either service.

The frontend uses relative `/api/v1/...` paths. Its Next.js rewrite sends these
to `WORKSPHERE_API_ORIGIN` (local default `http://127.0.0.1:4000`) so the
browser remains on the frontend origin. The backend gateway forwards only
`/api/v1/auth/*` to `AUTH_SERVICE_ORIGIN` (local default
`http://127.0.0.1:4100`); the auth service listens on loopback in development.
In production, configure HTTPS origins for both internal hops and keep the
auth service private. The gateway forwards the browser's exact `Origin` and
cookie and passes the auth service's `Set-Cookie` back unchanged.

Set `NODE_ENV` explicitly to exactly `development`, `test`, or `production`; startup fails with a safe message if it is missing or unsupported. Only explicit `development` uses the non-Secure `worksphere_session_dev` cookie and local CORS defaults (`http://localhost:3000` and `http://127.0.0.1:3100`). `test` and `production` cookies are Secure and use the `__Host-` prefix. Both require an explicit `CORS_ORIGINS` or `CORS_ORIGIN` exact-origin allowlist. Wildcards, paths, and credentials in an origin are rejected.

The auth service uses `HttpOnly`, `SameSite=Lax`, `Path=/` session cookies and exact-origin credentialed CORS. Production/test use the `__Host-` prefix and `Secure`, with no Domain attribute; explicit local development uses the separate non-Secure cookie. The cookie's `Expires` is the database-returned session expiry. State-changing authentication requests require an exact allowed `Origin`. Login and registration combine a trusted-client request limit with an account-and-client limit. A client cannot consume another client's account bucket, while the client limit caps attempts spread across account names. This does not stop coordinated distributed attacks; use shared rate-limit storage and edge abuse controls before multi-instance production. The auth service accepts requests only from configured gateway IPs and requires a gateway-generated `X-WorkSphere-Client-IP`; the business gateway strips caller-provided forwarding headers and computes `request.ip` using only `WORKSPHERE_TRUSTED_PROXY_ADDRESSES`. Any trusted ingress in front of the gateway must overwrite `X-Forwarded-For`; never trust arbitrary client-supplied forwarded headers. In production, bind the auth service to a private IP and configure `WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES` with the exact private gateway egress IPs. Network firewall rules should also allow only those gateways. In-memory rate limits and scrypt concurrency bounds are per process; multiple API instances need shared rate-limit storage. Authentication validates the session at request start; logout revokes future requests but cannot cancel a request that already passed authentication middleware.

Registration intentionally returns HTTP 409 when an email is already registered. The response text is generic, but the status code reveals account existence. Use an email-confirmation flow or normalize responses if that privacy tradeoff is unacceptable.

The legacy `CORS_ORIGIN` setting remains supported. Do not put secrets in `CORS_ORIGINS`; it contains browser origins only.

Session expiry is computed using PostgreSQL time (`statement_timestamp() + interval '7 days'`) and returned to the auth service for the cookie expiry. Registration writes the user and session in one transaction. Login creates the session transactionally after PostgreSQL validates a short-lived HMAC authorization ticket. In both cases the cookie is sent only after the transaction helper reports a successful commit.

## Database helpers

`withTransaction(pool, callback)` checks out one client, begins a transaction, commits on success, rolls back on error, and always releases the client. Tenant queries should use this helper rather than `pool.query`.

`withTenantContext(pool, { sessionTokenHash, organizationId }, callback)` sets `app.current_session_token_hash` transaction-locally, verifies the active session's user belongs to the requested organization through the database helper, then sets `app.current_organization_id`. Pass only the digest attached by validated authentication middleware. Never use request-supplied user IDs or PostgreSQL settings as proof of identity.

Migration 0004 replaces the permissive membership policies, enables and forces RLS on the identity/session tables and ticket tables, revokes direct runtime membership/session writes, and installs narrowly granted security-definer functions. It requires the separately provisioned `worksphere_authn` role and does not generate or insert ticket keys. Migrations `0001`–`0005` were applied and tested on `worksphere_local_test` (`security` `6/6`), and `0001`–`0008` were verified on two isolated PostgreSQL 17.12 validation databases on `2026-12-04`; DB-free source checks and mocked tests alone do not prove PostgreSQL isolation.

## Authentication capability boundary

`worksphere_app` and `worksphere_authn` are separate login roles and must not
be members of each other or of `worksphere_migrator`. Neither runtime role
owns WorkSphere objects, can create schemas, can bypass RLS, or can access the
migration ledger. The business process receives only `worksphere_app`.
The authentication process receives only `worksphere_authn` plus its HMAC key.
It exposes fixed registration/login/logout/me routes, not arbitrary SQL.

The login ticket uses HMAC-SHA-256 over this exact UTF-8 payload, separated by
newlines: `worksphere-login-v1`, key ID, audience, lowercase UUID, 32-byte
token digest as lowercase hex, expiry epoch milliseconds, and 32-byte random nonce as
lowercase hex. PostgreSQL verifies it with `public.hmac(data, key, 'sha256')`
from `pgcrypto`; PostgreSQL 17 documents this HMAC function. The verifier
compares all 32 bytes in a fixed loop and inserts a SHA-256 nonce digest under
a unique key in the same function call that creates the session. Tickets last
30 seconds. This is a shared-key MAC, not a public-key signature. [PostgreSQL
pgcrypto documentation](https://www.postgresql.org/docs/17/pgcrypto.html)

The service key is a canonical base64url encoding of 32 random bytes, supplied
as `WORKSPHERE_AUTH_TICKET_KEY` only to the auth service. Also configure a
unique, non-secret `WORKSPHERE_AUTH_ENVIRONMENT_ID` and exact
`WORKSPHERE_AUTH_EXPECTED_DATABASE`; the expected audience is composed as
`worksphere:<environment-id>:<database-name>`. The service verifies the actual
database and role at startup. Provision the raw key, ID, environment ID,
database identity, and exact composed audience out of band into the private
`worksphere_auth.login_ticket_keys` table after migration 0004 is separately
approved and applied. PostgreSQL checks the row's database identity against
`current_database()` and checks the audience composition before creating a
session. Use a distinct random environment ID, key, and audience for every
environment/database. Missing or mismatched provisioning fails closed. A
database clone can copy rows and keys; this is not cryptographic database
attestation, so never copy signing keys between environments. The migration
creates no key material. Rotate by
provisioning a new ID/key,
switching the service to it, retaining the prior ID only through the maximum
30-second ticket lifetime plus a small clock-skew grace, then disabling and
removing the old key. The nonce table prunes expired entries during successful
ticket creation. The auth service/key compromise permits login-session minting;
`worksphere_migrator` compromise exposes all objects and ticket key material.
The auth DB role alone cannot read the key table or directly write sessions,
but it can call the fixed login lookup function and therefore access hashes
for known email addresses. Keep that credential confined to the auth process.

PostgreSQL `FORCE ROW LEVEL SECURITY` also applies to table owners. The
security-definer functions run as `worksphere_migrator`, which is required to
be `NOSUPERUSER NOBYPASSRLS`; policies `ws_internal_owner_access` target only
that owner on the specific protected tables. Runtime policies target
`worksphere_app`. Runtime roles have no role membership or `SET ROLE` path to
the owner. This explicit owner policy enables fixed database functions; it is
not proof of tenant isolation until real PostgreSQL tests pass. [PostgreSQL
row-security documentation](https://www.postgresql.org/docs/17/ddl-rowsecurity.html)

### Runtime permission matrix

| Capability | `worksphere_app` | `worksphere_authn` | `worksphere_migrator` |
|---|---|---|---|
| Login / role attributes | LOGIN; NOINHERIT; no SUPERUSER/CREATEDB/CREATEROLE/BYPASSRLS/REPLICATION | Same | Migration-only LOGIN; NOINHERIT; no SUPERUSER/CREATEDB/CREATEROLE/BYPASSRLS/REPLICATION |
| Role memberships | None | None | None |
| Database | CONNECT; no CREATE | CONNECT; no CREATE | Migration database/schema rights as separately provisioned |
| `public` schema | USAGE; no CREATE | USAGE; no CREATE | Owns migration objects as applicable |
| `worksphere_auth` schema | USAGE; no CREATE | USAGE; no CREATE | Owns schema, tables, and functions |
| `worksphere_meta` schema/history | No privileges or ownership | No privileges or ownership | Owns migration ledger |
| Identity tables | Organizations SELECT and narrow UPDATE; safe user-column SELECT; memberships SELECT; no membership/session DML | No direct table privileges | Owner and migration-only DDL/DML, still subject to forced RLS |
| Ticket key/nonce tables | No access | No direct access | Owner; accessed by fixed definer verifier |
| Function EXECUTE | current actor, membership/manage checks, active-session lookup | login lookup, registration, ticketed session creation, active-session lookup, revoke | Owner of all functions |

The auth role must be provisioned separately before migration 0004; the
migration fails closed if its attributes or memberships are unsafe. These
source grants are not a substitute for verifying the actual PostgreSQL ACLs.

## Migration runner

The runner reads only `MIGRATION_DATABASE_URL`; it does not fall back to the API's `DATABASE_URL` or load a dotenv file. In local mode it accepts loopback PostgreSQL client hosts and, before any advisory lock or migration history/schema creation, verifies `current_database()`, `current_user`, server-reported `inet_server_addr()` and `inet_server_port()`, and an exact separately provisioned database comment marker. `WORKSPHERE_EXPECTED_MIGRATION_ROLE` must be exactly `worksphere_migrator`; the runner checks that it is LOGIN and has none of SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE, INHERIT, or REPLICATION. Local checks catch ordinary target mistakes but cannot defeat every SSH local-forwarding scenario; do not use tunnels or proxies for local migration verification. The runner uses a PostgreSQL advisory lock and stores migration version, filename, SHA-256 checksum, and apply time in `worksphere_meta.schema_migrations`.

Remote mode requires `WORKSPHERE_EXPECTED_REMOTE_DATABASE`, `WORKSPHERE_EXPECTED_REMOTE_MIGRATION_ROLE`, `WORKSPHERE_EXPECTED_REMOTE_HOSTNAME`, `WORKSPHERE_EXPECTED_REMOTE_SERVER_PORT`, and `WORKSPHERE_EXPECTED_REMOTE_INSTANCE_ID`. The expected hostname must be a canonical lowercase DNS hostname obtained and checked independently from the provider's connection details, and must exactly match the hostname parsed from `MIGRATION_DATABASE_URL`. The runner rejects missing, malformed, pooled Neon, or mismatched endpoints before creating a pool. Remote PostgreSQL TLS always uses `rejectUnauthorized: true`, verifies the certificate against that hostname, and supports a separately provided custom CA when needed. Before the advisory lock it also verifies the exact remote database, `worksphere_migrator` role, connected server port, and independently provisioned `worksphere-remote-instance:v1:<UUID>` database comment. It intentionally does not compare the server-reported IP to an expected IP because that address is not an independent endpoint identity and may change across provider compute restarts. The database marker can be copied and is not physical-server attestation. Keep the direct Neon endpoint: pooled endpoints are rejected because remote migration locking is session-scoped. Configure `MIGRATION_CA_CERT_PATH` only when the provider requires a custom CA; the URL hostname remains the TLS identity. Keep all target identity values separate from the URL and verify them against provider/database provisioning records. No remote database operation is implied by these source checks.

For local development, set the expected database to `worksphere_local_test`, the exact migration role, and the separately provisioned endpoint/marker values. Configure the connection variable privately in the current process environment; do not put a connection string in documentation or commit it. Keep this migration role separate from `worksphere_app` and from the API's `DATABASE_URL` role. Example PowerShell settings (replace the marker placeholder with the UUID provisioned on the local database):

```powershell
$env:WORKSPHERE_EXPECTED_DATABASE = "worksphere_local_test"
$env:WORKSPHERE_EXPECTED_MIGRATION_ROLE = "worksphere_migrator"
$env:WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS = "127.0.0.1"
$env:WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT = "5432"
$env:WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID = "<provisioned local instance UUID>"
```

Then configure `MIGRATION_DATABASE_URL` locally for that same database and role and run:

```powershell
npm run db:migrate
```

The existing SQL migrations 0001, 0002, and 0003 are unchanged. Migration 0004 is forward-only. The runner removes supported outer `BEGIN`/`COMMIT` wrappers in memory so each migration and history row share a transaction. It refuses to replay a WorkSphere schema that exists without migration history. That legacy state must be inspected and explicitly baselined before using this runner; automatic baseline is intentionally not provided. The runner does not create or alter database roles.

Do not point this command at Neon. No migration should be applied to an existing database until its current migration state and the security migration plan have been reviewed.

## Tests

Run tests that need no database:

```powershell
npm run test:unit
```

Run the complete Node test suite (PostgreSQL tests are skipped unless their dedicated local-only variables are set):

```powershell
npm test
```

The migration-runner integration test uses `WORKSPHERE_MIGRATION_TEST_URL` for a separate, empty disposable loopback database. It does not apply project migrations 0001–0004. It creates a history schema and probe table, so use a fresh database for each run.

The opt-in PostgreSQL security integration test additionally requires the three roles, endpoint/marker values above, and a test ticket key whose database row has the same audience. It verifies all three server endpoints, database markers, roles, and the recorded migration checksum before fixtures. It checks actual RLS and role behavior only after migration 0004 has been separately approved and applied. None of these database tests was run as part of the current source-only work.

## Read-only Neon development verification

`backend/.env.test` is ignored by Git and is not loaded by the API or by `npm test`. Copy `backend/.env.test.example` to that file locally, then fill it with the direct connection URL and endpoint ID from the `worksphere-dev-test` branch. Also set the Neon project ID, that branch's ID, and a Neon API key locally; the verification script uses the read-only Neon API to confirm the project, branch name, and endpoint-to-branch mapping before it opens a database connection. Never copy values from the production branch into this file.

Run the explicit verifier with `npm run db:verify-neon-test`. It reads only `backend/.env.test`, requires the `worksphere_app` role and `neondb`, rejects pooled or non-pinned endpoints, and checks the project, branch name, and endpoint-to-branch mapping through the Neon read-only management API before connecting to PostgreSQL. The database session is configured read-only; after connecting, it confirms database identity and reads schemas, tables, and migration history without printing credentials. Missing configuration or failed pre-connection target checks stop it before the PostgreSQL connection.

The PostgreSQL integration tests remain local-only. The migration integration test creates a history table and probe table; do not point it at Neon. The transaction integration test uses the loopback-only connection resolver and is not a Neon test. `npm test` does not load `.env.test` and cannot fall back to the API's `DATABASE_URL`.
# Database security foundation

The business API must connect with `worksphere_app`; the separate auth service
uses `worksphere_authn`; migrations use `worksphere_migrator`. Never point
`DATABASE_URL` at the migration role. Migration 0004 requires all three roles
to exist with the documented attributes and no memberships. It does not create
or alter roles.

Migration 0004 grants each runtime role only its required `worksphere_auth`
functions, enables and forces RLS on protected data/key tables, and keeps
membership DML denied until a separately reviewed authorized operation exists.

Tenant operations must call `withTenantContext` with the session digest attached
by validated authentication middleware. The helper sets
`app.current_session_token_hash` and `app.current_organization_id` with
transaction-local settings, verifies active membership in PostgreSQL, then
invokes the callback. Do not accept either setting from HTTP input. The legacy
`app.current_user_id` setting is not an identity source.

Security integration tests are opt-in and write only random disposable fixture
rows. They require `WORKSPHERE_TEST_DATABASE_URL` as `worksphere_app`,
`WORKSPHERE_TEST_AUTH_DATABASE_URL` as `worksphere_authn`, and
`WORKSPHERE_TEST_ADMIN_DATABASE_URL` as `worksphere_migrator`, all targeting
`worksphere_local_test`, plus a matching `WORKSPHERE_TEST_AUTH_TICKET_KEY_ID`,
`WORKSPHERE_TEST_AUTH_TICKET_KEY`, and
`WORKSPHERE_RUN_SECURITY_INTEGRATION=1`. They also require
`WORKSPHERE_TEST_AUTH_ENVIRONMENT_ID` and
`WORKSPHERE_TEST_AUTH_EXPECTED_DATABASE` to identify the dedicated local
integration-test environment. The environment ID is part of the login-ticket
audience, and the expected database must match the database actually reached;
both values must match the independently provisioned local test database and
its auth-ticket configuration. Do not reuse these values for another
environment. Before fixtures, the tests verify the
database/roles and compare the recorded 0004 checksum with the local migration.
Cleanup attempts each fixture group independently and closes all pools. The
suite does not apply migrations; review and approve its exact local operations
before running it.

After migration 0004 has been separately approved and applied to the disposable
local database, run `npm run test:postgres:security` from `backend` with the
explicit integration opt-in. The broader `npm run test:postgres` also includes
a fresh-database migration test and requires a separate empty disposable DB.
Do not set the integration opt-in for Neon or production. The unit tests are
database-free and do not prove PostgreSQL RLS behavior.

## Organization discovery and platform administrators

`GET /api/v1/organizations` is authenticated by the existing session middleware.
It accepts no actor ID: the business API sets the validated session-token digest
transaction-locally, and the database function returns only that session actor's
organization membership projection (`id`, `name`, `slug`, `role`, and
`createdAt`). An authenticated user with no memberships receives an empty array.
Database or transaction failures return the existing generic 503
`AUTHENTICATION_UNAVAILABLE` response.

Platform administrators are independent of organization roles. Migration
`0005_organization_discovery_platform_admin.sql` adds an explicit grant ledger
and a no-argument authorization function that derives the actor through the
active session. `worksphere_app` receives only EXECUTE on the narrow discovery
and authorization functions; it receives no direct access to the platform-admin
grant table. No public route grants or revokes platform-admin access. The
`worksphere_authn` role receives no new privileges.

Platform-admin grants and revocations are operator-provisioned using the
restricted migration credential only after an approved change request and
independent verification of the target user's immutable account UUID. Supply
the operator identity and change reference in the grant/revocation audit
columns. These text audit fields are operator assertions, not database-authenticated
identity or a tamper-proof audit log. Keep the migration credential restricted,
review provisioning activity, and use database audit logging if tamper-evident
operator attribution is required. No self-service or browser-facing provisioning
is supported. After migration 0005 is approved and applied, the operator process
uses a reviewed, parameterized database-client operation equivalent to:

```sql
INSERT INTO worksphere_auth.platform_admin_grants
  (user_id, granted_by, grant_reference)
VALUES ($1::uuid, $2, $3);
```

Revocation updates the active grant with `revoked_at`, `revoked_by`, and a
`revocation_reference`; the partial unique index permits a later, separately
approved grant. Do not expose either operation through an API endpoint. This is
a documentation example only; no SQL was executed by this implementation.

Migration 0005 is source-only until separately reviewed and approved. It does
not alter migrations 0001–0004 or existing role attributes/grants. It fails if
the expected migration owner, schema, protected tables, FORCE RLS state, or
existing migration-owner policies are absent. The new grant table also enables
and forces RLS with access limited to the trusted migration owner policy. Both
SECURITY DEFINER functions are owned by `worksphere_migrator`, use a fixed
`pg_catalog, pg_temp` search path, set `row_security = on`, fully qualify table
and helper references, revoke PUBLIC execution, and grant only the required
function execution to `worksphere_app`. FORCE RLS remains enabled; the owner
functions rely on the explicitly scoped migration-owner policies, not
BYPASSRLS. These properties still require real PostgreSQL security integration
tests before tenant isolation can be claimed.

Review the source from the `backend` directory with:

```powershell
Get-Content ..\database\migrations\0005_organization_discovery_platform_admin.sql
npm run test:unit
npm run check
```

After independent review and explicit approval to modify the local database,
the supported migration command is `npm run db:migrate` from `backend`, with the
approved local migration environment configured in that process. Do not run it
against Neon or production. PostgreSQL tests for identity-derived discovery,
platform-admin grants/revocation, FORCE RLS, runtime privilege boundaries,
forged context, and pooled-connection reuse remain pending and must not be
treated as passed by the unit suite.

## Project and task management

The current source exposes organization-scoped project and milestone list,
create, read, and update operations in `src/routes/projects.js`, plus task
list/create/read/versioned-update, comment list/create, and append-only activity
read operations in `src/routes/tasks.js`. Service authorization is in
`src/projects/service.js` and `src/tasks/`; database RLS, triggers, and grants
are defined by forward migration 0006 in
`../database/migrations/0006_task_management.sql`.

Database-free tests cover the source contracts and SQL shape. The 2026-12-04 task service test passed 1/1 against migration 0006, and the historical a02-http-postgres.integration.test.js passed 1/1 for selected project/task routes through an in-process Express app with PostgreSQL on migrations 0001–0008. The 2026-12-05 Stage 2 test separately reported organization creation and member role/removal over local Express HTTP/PostgreSQL with migrations 0001–0014, and on 2026-12-07 migrations 0001–0016 passed on an isolated disposable PostgreSQL 17.12 cluster. Broader project/task route coverage, deployed services, and browser-to-API flows remain incomplete. The outbox records idempotent events transactionally and the in-process TenantRealtimeBroker emits tenant-scoped SSE updates after task/comment commits; live background outbox polling awaits Redis/BullMQ and worksphere_worker access. Attachment metadata/routes (`0015`–`0016`) are implemented and fail closed without a real malware scanner and persistent storage; hard-delete operations and comment editing/deletion remain absent.
## Organization invitations, roster, and teams

Migrations 0007_organization_invitations_and_teams.sql and 0008_fix_accept_invitation_returning.sql added the invitation and team relations with enabled and forced RLS, migration-owner-only policies, narrow worksphere_app grants, and fixed-search-path SECURITY DEFINER functions. Invitation acceptance derives the actor from active session context and inserts membership atomically with acceptance. The 2026-12-04 service-level PostgreSQL validation covered migrations 0001–0008. Separately, the learner reported Stage 2 verification through migration 0014 and local Express HTTP/PostgreSQL tests for organization creation and member management. Invitation/team PostgreSQL evidence remains service-level; live Express HTTP coverage for invitation/team routes remains pending.

### Endpoints

All organization-scoped routes require the existing authenticated session and independently establish a transaction-local, membership-verified organization context.

| Method and path | Purpose | Permission |
| --- | --- | --- |
| `GET /api/v1/organizations/:organizationId/members` | Restricted member roster (`id`, `fullName`, `role`, `joinedAt`) with `limit`/`offset` | Owner, admin, manager |
| `GET /api/v1/organizations/:organizationId/invitations` | List invitations with optional `status`, `limit`, and `offset` | Owner/admin; RLS further limits admins to invitation roles they may manage |
| `POST /api/v1/organizations/:organizationId/invitations` | Create invitation using `{ email, role }` | Owner may invite any organization role; admin may invite manager/member only |
| `POST /api/v1/organizations/:organizationId/invitations/:invitationId/revoke` | Revoke an unaccepted invitation | Same role limits as creation |
| `POST /api/v1/invitations/accept` | Accept using `{ token }` on the authenticated account | Authenticated account email must match; database checks token digest, expiry and one-time state |
| `GET /api/v1/organizations/:organizationId/teams` | List teams | Organization member |
| `POST /api/v1/organizations/:organizationId/teams` | Create team using `{ name, description? }` | Owner/admin/manager |
| `PATCH /api/v1/organizations/:organizationId/teams/:teamId` | Update permitted team fields | Owner/admin/manager |
| `GET /api/v1/organizations/:organizationId/teams/:teamId/members` | List team members | Organization member |
| `POST /api/v1/organizations/:organizationId/teams/:teamId/members` | Add `{ userId, role }`, where role is `lead` or `member` | Owner/admin/manager; target must already be an organization member |
| `PATCH /api/v1/organizations/:organizationId/teams/:teamId/members/:userId` | Change team role | Owner/admin/manager |
| `DELETE /api/v1/organizations/:organizationId/teams/:teamId/members/:userId` | Remove team membership | Owner/admin/manager |

Inputs reject unknown fields and malformed IDs, pagination is bounded, and SQL values are parameterized. Unknown or cross-tenant targets return non-disclosing not-found responses. Validation errors use 400, insufficient permissions 403, state conflicts 409, and infrastructure failures generic 503 responses.

Invitation tokens are 32 random bytes encoded as base64url. Only a SHA-256 digest is persisted. The raw token is returned once by the create response for manual sharing; it is not emailed or logged. Invitations expire after seven days (the database permits a maximum 30-day window), can be revoked before acceptance, and cannot be accepted twice. Expired pending invitations should be revoked before a replacement because the pending-email uniqueness constraint remains until revoke/acceptance.

Teams are membership groupings only; no project assignment, notification delivery, email integration, or team deletion is implemented. Team membership cascades when its organization membership is removed; audit actor references use restrictive foreign keys so user deletion cannot silently erase invitation/team attribution.

### Verification

Database-free coverage is included in npm run test:unit, with syntax/static validation in npm run check. The separately reported Stage 2 integration test covers organization creation and member role/removal over its local Express HTTP/PostgreSQL path; the invitations/teams PostgreSQL evidence below is service-level and does not establish live HTTP route coverage. The opt-in npm run test:postgres:invitations-teams is gated by WORKSPHERE_RUN_INVITATION_TEAM_INTEGRATION=1 and dedicated WORKSPHERE_INVITATION_TEAM_TEST_* settings. It requires a separately provisioned, empty disposable PostgreSQL 17 database named worksphere_invite_team_test_<32-hex>, local endpoint identity/marker checks, worksphere_app and worksphere_migrator URLs, and migrations 0007–0008 applied with matching checksums. It explicitly rejects worksphere_local_test; it does not create databases or apply migrations. On 2026-12-04, this suite passed (1 passed, 0 failed) against worksphere_invite_team_test_7c6d57e05e1c420fa1de5ae24a61f24b with 0001–0008 applied; live Express HTTP-to-PostgreSQL invitation/team route E2E and test:postgres:security re-execution against 0008 remain pending.







## Migration 0016 rate-limit storage ownership

Forward migration `0016_rate_limit_storage.sql` adds a PostgreSQL fixed-window counter store and narrowly scoped `SECURITY DEFINER` entry points. The project/task attachment upload routes run session authentication before the limiter; the limiter itself also rejects missing/invalid user IDs before querying. It calls `worksphere_rate_limit.consume_rate_limit(...)` through the existing `worksphere_app` pool, using a namespaced SHA-256 digest of the authenticated user UUID. The raw user identifier and digest are not returned or logged. Database errors, a missing migration, malformed function results, or missing pool access fail closed with a generic 503; there is no process-local fallback. Each limiter instance bounds its query wait to 2 seconds and permits at most 4 outstanding queries; a timed-out query retains its permit until its underlying promise settles, so a stalled database can cause later uploads on that instance to fail closed rather than accumulate unlimited query work. These are per-process bounds, not a cross-replica bound. The 10-per-user-per-hour limit is shared across API instances only after migration 0016 has been provisioned and applied. The learner reports migration 0016 passed validation on a fresh isolated PostgreSQL 17.12 cluster. The application middleware/function path has database-free mocked coverage but no combined live PostgreSQL verification; production database state is unverified.

Migrations through `0015` must be applied before provisioning the dedicated owner. The existing runner keeps its database identity and restricted `worksphere_migrator` checks for all migrations. If the first normal migration run reaches `0016` before its prerequisite has been provisioned, it stops at the 0016 preflight; earlier migrations are individually committed with their ledger rows, and migration 0016 has not started. Verify the destination and ledger through `0015` before proceeding. The runner intentionally does not create roles, grant schema privileges, or apply any migration as a different role.

After migrations `0001`–`0015` are verified, a separately approved database operator provisions the prerequisite once, using a session authorized to create roles and schemas. Stop for review if any role or schema already exists or if any preflight fact differs; do not repair or overwrite it by guessing. The intended PostgreSQL 17 grants are:

```sql
CREATE ROLE worksphere_rate_limit_owner
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE SCHEMA worksphere_rate_limit AUTHORIZATION worksphere_rate_limit_owner;
GRANT worksphere_rate_limit_owner TO worksphere_migrator
  WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
GRANT USAGE, CREATE ON SCHEMA worksphere_rate_limit TO worksphere_migrator;
GRANT USAGE ON SCHEMA worksphere_rate_limit
  TO worksphere_app, worksphere_authn, worksphere_worker;
```

The owner must have no database-level `CREATE`. The schema must have no `PUBLIC` or unapproved ACL entries. `worksphere_migrator` receives only the temporary schema `CREATE` needed to construct and transfer the objects; the migration runner verifies the exact SET-only membership and schema state at the pending-0016 boundary. The migration executes fully as `worksphere_migrator`, transfers only its table and functions to `worksphere_rate_limit_owner`, revokes the temporary `CREATE` in the same transaction, verifies the resulting owner/RLS/ACL/function postconditions, then the runner verifies both `current_user` and `session_user` before writing the 0016 history record in that transaction.

After a migration error, the runner reacquires the advisory lock on a newly identity-verified connection and runs a read-only catalog snapshot for diagnostics. That query checks selected schema ACLs, relations, functions, types, columns, constraints, policies, triggers, rules, defaults and related grants, but it does not fingerprint function bodies/signatures completely, index expressions, constraint definitions, column properties/default expressions, policy permissiveness, every ACL detail, or every PostgreSQL object class. It is therefore not an exhaustive inventory and is never used to classify the destination as `empty`, `expected`, `rolled-back`, or `committed`. Any failed or ambiguous migration-0016 outcome requires operator review, even after a confirmed transaction rollback; the runner does not drop objects, retry migration 0016, or revoke the bootstrap `CREATE` grant. After a confirmed rollback, an operator with grantor/owner authority must independently verify destination identity and the complete relevant object/privilege state, then revoke the temporary grant in a separate approved operation. After a process crash or ambiguous commit, inspect identity, ledger/checksum and object/privilege state before invoking the runner again. Partial, altered, unexpected or uninspectable state must be reviewed, never dropped or repaired automatically.

Database-free migration-runner unit tests exercise the conditional preflight, role identity, migration/ledger transaction order, failure rollback, and the conservative operator-review recovery decision. They do not establish PostgreSQL 17 behavior, catalog completeness, RLS enforcement, ownership transfer, or grantor authority. The learner reports migration 0016 validation on a fresh isolated PostgreSQL 17.12 cluster; this is not production database verification, and any remote or production migration remains separately approval-gated.

## Render Web Service compatibility (portfolio/demo only)

Render's Node web service assigns `PORT`; the launcher forwards it only to the business child, where it takes precedence over `API_PORT`. The business listener binds `0.0.0.0` for Render ingress. Configure the Render service Root Directory as `backend`, Build Command `npm ci`, and Start Command `node src/launch-service.js both`. This uses the existing supervisor and starts the API and auth as separate child processes in the same service instance. Do not use the default `npm start` command for this topology: it starts only the business child. These settings follow Render's [web-service port requirements](https://render.com/docs/web-services).

In `both` mode the launcher overrides the auth child to bind exactly to `127.0.0.1`, trusts only that exact loopback gateway peer, and configures the business child to call `http://127.0.0.1:<AUTH_API_PORT>`. The auth process has no public listener. Do not set a public auth origin or expose the auth port through another service. Production readiness remains `GET /api/v1/health/ready`, which checks both PostgreSQL and auth; `GET /api/v1/health` is the basic liveness response. Configure Render's health-check path to `/api/v1/health/ready` so an instance is not treated as ready before both dependencies respond.

Required Render environment variable names include `NODE_ENV`, platform-provided `PORT`, `DATABASE_URL`, `WORKSPHERE_AUTH_DATABASE_URL`, `WORKSPHERE_AUTH_TICKET_KEY`, `WORKSPHERE_AUTH_TICKET_KEY_ID`, `WORKSPHERE_AUTH_ENVIRONMENT_ID`, `WORKSPHERE_AUTH_EXPECTED_DATABASE`, `WORKSPHERE_AUTH_TICKET_AUDIENCE`, and `CORS_ORIGINS`. `WORKSPHERE_TRUSTED_PROXY_ADDRESSES` is optional: leave it unset unless the exact socket-peer addresses of the ingress proxies have been observed and independently verified. An empty allowlist disables Express proxy trust, so caller-supplied forwarding headers are ignored. This avoids trusting guessed or dynamic Render addresses. IP-based authentication limits therefore see the ingress peer and may bucket unrelated visitors together; account/login controls remain per process. Attachment upload limits use PostgreSQL shared storage after migration 0016, but the migration has learner-reported isolated PostgreSQL 17.12 validation, while the application middleware/function path has not been verified together against PostgreSQL. The launcher supplies the co-located auth bind, gateway allowlist, and origin; do not provide caller-controlled overrides for those in `both` mode. `WORKSPHERE_DATABASE_CA_CERT_PATH` and `WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH` are optional paths when the respective PostgreSQL service requires a custom CA. Remote PostgreSQL connections always require certificate-verified TLS. Refresh tokens remain disabled unless deliberately configured after their production requirements are validated. Never put values in source or documentation.

**Not production-ready until deployed and verified:** Render documents Free web services as unsuitable for production, with restarts/suspension and resource limitations ([Free plan limits](https://render.com/docs/free)). Free web services can initiate private-network requests but cannot receive them ([private networking](https://render.com/docs/private-network)), so a separate Free auth service cannot be a private receiver. Co-location keeps auth bound to loopback and avoids public auth ingress. With proxy trust disabled, the app does not need to guess Render ingress IPs; verify on the deployed service that Express sees the direct socket peer and ignores forged forwarding headers. Configure Render's health check path as `/api/v1/health/ready` ([health checks](https://render.com/docs/health-checks)); its behavior under dependency outages still requires runtime observation. Verify that the configured PostgreSQL hostname matches the certificate and any custom CA file is securely available before deployment. Do not use the 512 MiB free instance for this two-process service; memory use with both Node processes has not been profiled, so select a paid plan with adequate headroom and confirm with runtime metrics before public demonstration. **Attachment upload remains fail-closed and unavailable in the default app configuration:** `createUnavailableMalwareScanner()` is installed by default, so no upload can become available until a real scanner with a bounded, cancellation-aware integration is configured. `scanWithDeadline()` aborts cooperatively and destroys its input stream, but cannot forcibly terminate arbitrary scanner work. If a configured scanner ignores cancellation past its deadline, that scanner instance is quarantined for the life of the service instance, preventing later uploads from starting additional scanner work. Production still requires a real scanner that honors cancellation and enforces its own hard execution/resource deadline. Migration 0016 must also be provisioned/applied before shared attachment upload limiting can admit requests. The `prune_expired_rate_limits` database function is worker-only and no scheduled rate-limit cleanup consumer is currently wired; expired rows are therefore not actively pruned by this change. Attachment metadata/storage cleanup worker setup, analytics, notification delivery, and external integrations must remain unavailable or clearly disclosed unless their dependencies are separately configured and verified. A Vercel frontend must set `WORKSPHERE_API_ORIGIN` to the HTTPS Render API origin; its Vercel origin must also appear in the exact CORS allowlist where browser-origin checks apply. Cookie propagation through the external rewrite must be tested before relying on browser session persistence.
