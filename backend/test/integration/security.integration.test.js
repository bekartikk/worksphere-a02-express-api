import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
import { createAuthRouter } from "../../src/routes/auth.js";
import { checksumMigration, resolveLoopbackDatabaseConfig } from "../../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity, verifyDatabaseIdentity } from "../../src/db/destination-identity.js";
import { digestSessionToken } from "../../src/auth/sessions.js";
import { createLoginTicket, decodeTicketKey } from "../../src/auth/login-tickets.js";
import { TenantAccessError, withTenantContext } from "../../src/db/tenant-context.js";
import { withTransaction } from "../../src/db/transactions.js";

const enabled = process.env.WORKSPHERE_RUN_SECURITY_INTEGRATION === "1";
const appUrl = process.env.WORKSPHERE_TEST_DATABASE_URL;
const authUrl = process.env.WORKSPHERE_TEST_AUTH_DATABASE_URL;
const adminUrl = process.env.WORKSPHERE_TEST_ADMIN_DATABASE_URL;
const authTicketKeyValue = process.env.WORKSPHERE_TEST_AUTH_TICKET_KEY;
const authTicketKeyId = process.env.WORKSPHERE_TEST_AUTH_TICKET_KEY_ID;
const authEnvironmentId = process.env.WORKSPHERE_TEST_AUTH_ENVIRONMENT_ID;
const authExpectedDatabase = process.env.WORKSPHERE_TEST_AUTH_EXPECTED_DATABASE;
const authTicketAudience = authEnvironmentId && authExpectedDatabase
  ? `worksphere:${authEnvironmentId}:${authExpectedDatabase}`
  : undefined;
const localServerAddress = process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS;
const localServerPort = Number(process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT);
const localInstanceId = process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID;
const postgresTest = enabled
  ? test
  : (name, callback) => test(name, { skip: "set WORKSPHERE_RUN_SECURITY_INTEGRATION=1 after approving disposable local database operations" }, callback);

postgresTest("runtime RLS, session context, privilege boundaries, and auth flow on local PostgreSQL", async (t) => {
  assert.ok(appUrl && authUrl && adminUrl && authTicketKeyValue && authTicketKeyId && authTicketAudience,
    "Configure the three local test roles and database-bound ticket identity only after approving database operations.");
  assert.equal(authExpectedDatabase, "worksphere_local_test", "the auth ticket audience must name the approved local database");
  const expectedEndpoint = { serverAddress: localServerAddress, serverPort: localServerPort, localInstanceId };
  const expectedIdentities = [
    resolveExpectedDatabaseIdentity({ databaseName: "worksphere_local_test", roleName: "worksphere_app", ...expectedEndpoint }),
    resolveExpectedDatabaseIdentity({ databaseName: "worksphere_local_test", roleName: "worksphere_authn", ...expectedEndpoint }),
    resolveExpectedDatabaseIdentity({ databaseName: "worksphere_local_test", roleName: "worksphere_migrator", ...expectedEndpoint })
  ];
  const { Pool } = pg;
  const testTicketKey = decodeTicketKey(authTicketKeyValue);
  let appPool;
  let authPool;
  let adminPool;
  const testTicketNonceDigests = [];
  const issuedLoginTickets = [];
  const migrationPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations/0004_secure_runtime_access.sql");
  const localMigrationChecksum = checksumMigration(await readFile(migrationPath, "utf8"));
  const suffix = randomUUID();
  const emailA = `security-a-${suffix}@example.test`;
  const emailB = `security-b-${suffix}@example.test`;
  const authEmail = `security-auth-${suffix}@example.test`;
  const orgSlugA = `security-a-${suffix}`;
  const orgSlugB = `security-b-${suffix}`;
  const sessionTokenHash = randomBytes(32);
  const expiredHash = randomBytes(32);
  const revokedHash = randomBytes(32);
  let orgA;
  let orgB;
  let targetVerified = false;
  let testTicketKeyProvisioned = false;
  let userA;
  let userB;

  try {
    const [appConfig, authConfig, adminConfig] = await Promise.all([
      resolveLoopbackDatabaseConfig(appUrl),
      resolveLoopbackDatabaseConfig(authUrl),
      resolveLoopbackDatabaseConfig(adminUrl)
    ]);
    appPool = createIdentityCheckedPool(new Pool({ ...appConfig, max: 1 }), expectedIdentities[0]);
    authPool = createIdentityCheckedPool(new Pool({ ...authConfig, max: 2 }), expectedIdentities[1]);
    adminPool = createIdentityCheckedPool(new Pool({ ...adminConfig, max: 2 }), expectedIdentities[2]);
    await Promise.all([
      appPool.verify(), authPool.verify(), adminPool.verify()
    ]);
    const appliedSecurityMigration = await adminPool.query(`
      SELECT checksum FROM worksphere_meta.schema_migrations WHERE version = '0004'
    `);
    assert.equal(appliedSecurityMigration.rowCount, 1, "migration 0004 must be separately applied before this test");
    assert.equal(appliedSecurityMigration.rows[0].checksum.trim(), localMigrationChecksum,
      "recorded migration 0004 must match the reviewed local source before fixtures are created");
    targetVerified = true;

    await adminPool.query(`
      INSERT INTO worksphere_auth.login_ticket_keys
        (key_id, key_bytes, environment_id, database_identity, audience, enabled, valid_until)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [authTicketKeyId, testTicketKey, authEnvironmentId, authExpectedDatabase, authTicketAudience, true, null]);
    testTicketKeyProvisioned = true;

    const runtimePrivileges = await appPool.query(`
      SELECT role.rolsuper, role.rolcreatedb, role.rolcreaterole,
             role.rolbypassrls, role.rolinherit, role.rolreplication,
             has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_database_objects,
             has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_public_objects,
             has_column_privilege(current_user, 'public.users', 'full_name', 'SELECT') AS can_read_safe_user_fields,
             has_column_privilege(current_user, 'public.users', 'password_hash', 'SELECT') AS can_read_password_hash,
             has_table_privilege(current_user, 'public.organization_memberships', 'INSERT') AS can_insert_memberships,
             has_table_privilege(current_user, 'public.user_sessions', 'SELECT') AS can_read_sessions,
             has_schema_privilege(current_user, 'worksphere_meta', 'USAGE') AS can_access_migration_schema,
             has_function_privilege(current_user, 'worksphere_auth.lookup_user_for_login(text)', 'EXECUTE') AS can_lookup_login
      FROM pg_catalog.pg_roles AS role WHERE role.rolname = current_user
    `);
    const privilegeRow = runtimePrivileges.rows[0];
    assert.equal(privilegeRow.rolsuper, false);
    assert.equal(privilegeRow.rolcreatedb, false);
    assert.equal(privilegeRow.rolcreaterole, false);
    assert.equal(privilegeRow.rolbypassrls, false);
    assert.equal(privilegeRow.rolinherit, false);
    assert.equal(privilegeRow.rolreplication, false);
    assert.equal(privilegeRow.can_create_database_objects, false);
    assert.equal(privilegeRow.can_create_public_objects, false);
    assert.equal(privilegeRow.can_read_safe_user_fields, true);
    assert.equal(privilegeRow.can_read_password_hash, false);
    assert.equal(privilegeRow.can_insert_memberships, false);
    assert.equal(privilegeRow.can_read_sessions, false);
    assert.equal(privilegeRow.can_access_migration_schema, false);
    assert.equal(privilegeRow.can_lookup_login, false);

    const authPrivileges = await authPool.query(`
      SELECT role.rolsuper, role.rolcreatedb, role.rolcreaterole, role.rolbypassrls, role.rolinherit, role.rolreplication,
             has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_database_objects,
             has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_public_objects,
             has_table_privilege(current_user, 'public.users', 'SELECT') AS can_read_users,
             has_table_privilege(current_user, 'public.user_sessions', 'SELECT') AS can_read_sessions,
             has_table_privilege(current_user, 'public.user_sessions', 'INSERT') AS can_insert_sessions,
             has_table_privilege(current_user, 'worksphere_auth.login_ticket_keys', 'SELECT') AS can_read_ticket_key,
             has_schema_privilege(current_user, 'worksphere_meta', 'USAGE') AS can_access_migration_schema,
             has_function_privilege(current_user, 'worksphere_auth.create_login_session_ticket(uuid,bytea,text,bigint,text,text,bytea)', 'EXECUTE') AS can_call_ticket_function,
             has_function_privilege(current_user, 'worksphere_auth.current_actor_id()', 'EXECUTE') AS can_call_tenant_helper
      FROM pg_catalog.pg_roles AS role WHERE role.rolname = current_user
    `);
    assert.equal(authPrivileges.rows[0].rolsuper, false);
    assert.equal(authPrivileges.rows[0].rolcreatedb, false);
    assert.equal(authPrivileges.rows[0].rolcreaterole, false);
    assert.equal(authPrivileges.rows[0].rolbypassrls, false);
    assert.equal(authPrivileges.rows[0].rolinherit, false);
    assert.equal(authPrivileges.rows[0].rolreplication, false);
    assert.equal(authPrivileges.rows[0].can_create_database_objects, false);
    assert.equal(authPrivileges.rows[0].can_create_public_objects, false);
    assert.equal(authPrivileges.rows[0].can_read_users, false);
    assert.equal(authPrivileges.rows[0].can_read_sessions, false);
    assert.equal(authPrivileges.rows[0].can_insert_sessions, false);
    assert.equal(authPrivileges.rows[0].can_read_ticket_key, false);
    assert.equal(authPrivileges.rows[0].can_access_migration_schema, false);
    assert.equal(authPrivileges.rows[0].can_call_ticket_function, true);
    assert.equal(authPrivileges.rows[0].can_call_tenant_helper, false);

    const migratorPrivileges = await adminPool.query(`
      SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit, rolreplication
      FROM pg_catalog.pg_roles WHERE rolname = current_user
    `);
    assert.equal(migratorPrivileges.rows[0].rolcanlogin, true);
    for (const attribute of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolbypassrls", "rolinherit", "rolreplication"]) {
      assert.equal(migratorPrivileges.rows[0][attribute], false, `worksphere_migrator must have ${attribute}=false`);
    }

    const roleBoundary = await adminPool.query(`
      SELECT
        NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_auth_members AS membership
          WHERE membership.member IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator'))
             OR membership.roleid IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator'))
        ) AS no_role_memberships,
        NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class AS object
          JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.relnamespace
          JOIN pg_catalog.pg_roles AS role ON role.oid = object.relowner
          WHERE role.rolname IN ('worksphere_app', 'worksphere_authn')
            AND namespace.nspname IN ('public', 'worksphere_auth', 'worksphere_meta')
        ) AS no_runtime_relation_ownership,
        NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_proc AS object
          JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.pronamespace
          JOIN pg_catalog.pg_roles AS role ON role.oid = object.proowner
          WHERE role.rolname IN ('worksphere_app', 'worksphere_authn')
            AND namespace.nspname IN ('public', 'worksphere_auth', 'worksphere_meta')
        ) AS no_runtime_function_ownership,
        NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_namespace AS namespace
          JOIN pg_catalog.pg_roles AS role ON role.oid = namespace.nspowner
          WHERE role.rolname IN ('worksphere_app', 'worksphere_authn')
            AND namespace.nspname IN ('public', 'worksphere_auth', 'worksphere_meta')
        ) AS no_runtime_schema_ownership,
        (SELECT count(*) = 4 FROM pg_catalog.pg_class AS object
         JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.relnamespace
         JOIN pg_catalog.pg_roles AS role ON role.oid = object.relowner
         WHERE role.rolname = 'worksphere_migrator' AND namespace.nspname = 'public'
           AND object.relname IN ('organizations', 'users', 'organization_memberships', 'user_sessions')) AS migrator_owns_protected_tables,
        EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'worksphere_auth'
                AND nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')) AS migrator_owns_auth_schema,
        (SELECT count(*) = 10 FROM pg_catalog.pg_proc AS object
         JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.pronamespace
         JOIN pg_catalog.pg_roles AS role ON role.oid = object.proowner
         WHERE role.rolname = 'worksphere_migrator' AND namespace.nspname = 'worksphere_auth') AS migrator_owns_definer_functions,
        EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'worksphere_meta'
                AND nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')) AS migrator_owns_history_schema,
        EXISTS (SELECT 1 FROM pg_catalog.pg_class AS object
                JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.relnamespace
                WHERE namespace.nspname = 'worksphere_meta' AND object.relname = 'schema_migrations'
                  AND object.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')) AS migrator_owns_history_table
    `);
    assert.equal(roleBoundary.rows[0].no_role_memberships, true);
    assert.equal(roleBoundary.rows[0].no_runtime_relation_ownership, true);
    assert.equal(roleBoundary.rows[0].no_runtime_function_ownership, true);
    assert.equal(roleBoundary.rows[0].no_runtime_schema_ownership, true);
    assert.equal(roleBoundary.rows[0].migrator_owns_protected_tables, true);
    assert.equal(roleBoundary.rows[0].migrator_owns_auth_schema, true);
    assert.equal(roleBoundary.rows[0].migrator_owns_definer_functions, true);
    assert.equal(roleBoundary.rows[0].migrator_owns_history_schema, true);
    assert.equal(roleBoundary.rows[0].migrator_owns_history_table, true);

    const userRows = await adminPool.query(`
      INSERT INTO public.users (email, password_hash, full_name)
      VALUES ($1, 'integration-only-placeholder', 'Security A'),
             ($2, 'integration-only-placeholder', 'Security B')
      RETURNING id, email
    `, [emailA, emailB]);
    userA = userRows.rows.find((row) => row.email === emailA).id;
    userB = userRows.rows.find((row) => row.email === emailB).id;
    const orgRows = await adminPool.query(`
      INSERT INTO public.organizations (name, slug)
      VALUES ('Security A', $1), ('Security B', $2)
      RETURNING id, slug
    `, [orgSlugA, orgSlugB]);
    orgA = orgRows.rows.find((row) => row.slug === orgSlugA).id;
    orgB = orgRows.rows.find((row) => row.slug === orgSlugB).id;
    await adminPool.query(`
      INSERT INTO public.organization_memberships (organization_id, user_id, role)
      VALUES ($1, $2, 'admin')
    `, [orgA, userA]);
    await adminPool.query(`
      INSERT INTO public.user_sessions (user_id, token_hash, expires_at)
      VALUES ($1, $2, statement_timestamp() + interval '1 hour')
    `, [userA, sessionTokenHash]);
    await adminPool.query(`
      INSERT INTO public.user_sessions (user_id, token_hash, created_at, expires_at)
      VALUES ($1, $2, statement_timestamp() - interval '2 days', statement_timestamp() - interval '1 day')
    `, [userA, expiredHash]);
    await adminPool.query(`
      INSERT INTO public.user_sessions (user_id, token_hash, created_at, expires_at, revoked_at)
      VALUES ($1, $2, statement_timestamp() - interval '2 days', statement_timestamp() + interval '1 day', statement_timestamp() - interval '1 day')
    `, [userA, revokedHash]);

    await t.test("setting a forged user GUC does not establish database identity", async () => {
      const actor = await withTransaction(appPool, async (client) => {
        await client.query("SELECT set_config('app.current_user_id', $1, true)", [userB]);
        const result = await client.query("SELECT worksphere_auth.current_actor_id() AS actor_id");
        return result.rows[0].actor_id;
      });
      assert.equal(actor, null);
    });

    await t.test("direct membership writes and cross-tenant table reads/writes are denied", async () => {
      await appPool.query("SELECT set_config('app.current_user_id', $1, false)", [userA]);
      await assert.rejects(
        appPool.query("INSERT INTO public.organization_memberships (organization_id, user_id) VALUES ($1, $2)", [orgB, userA]),
        (error) => error.code === "42501"
      );
      const noTenant = await appPool.query("SELECT id FROM public.organizations WHERE id = $1", [orgA]);
      assert.equal(noTenant.rowCount, 0, "missing tenant context must not reveal organizations");
      const noIdentity = await appPool.query("SELECT id FROM public.users WHERE id = $1", [userA]);
      assert.equal(noIdentity.rowCount, 0, "a user-id setting cannot establish identity");
      await appPool.query("RESET app.current_user_id");
    });

    await t.test("tenant context derives actor from an active session and rejects another organization", async () => {
      const successful = await withTenantContext(appPool, {
        sessionTokenHash: sessionTokenHash.toString("hex"), organizationId: orgA
      }, async (client) => {
        const result = await client.query(`
          SELECT worksphere_auth.current_actor_id() AS actor_id,
                 current_setting('app.current_organization_id', true) AS organization_id
        `);
        const scopedRows = await client.query(
          "SELECT id FROM public.organizations WHERE id = ANY($1::uuid[]) ORDER BY id",
          [[orgA, orgB]]
        );
        const safeUserRows = await client.query("SELECT id FROM public.users ORDER BY id");
        const crossTenantUpdate = await client.query(
          "UPDATE public.organizations SET name = 'cross-tenant-tamper' WHERE id = $1",
          [orgB]
        );
        return { ...result.rows[0], scopedIds: scopedRows.rows.map((row) => row.id), safeUserIds: safeUserRows.rows.map((row) => row.id), crossTenantUpdated: crossTenantUpdate.rowCount };
      });
      assert.equal(successful.actor_id, userA);
      assert.equal(successful.organization_id, orgA);
      assert.deepEqual(successful.scopedIds, [orgA]);
      assert.deepEqual(successful.safeUserIds, [userA]);
      assert.equal(successful.crossTenantUpdated, 0);
      await assert.rejects(withTenantContext(appPool, {
        sessionTokenHash: sessionTokenHash.toString("hex"), organizationId: orgB
      }, async () => assert.fail("cross-organization callback must not run")), TenantAccessError);
      const afterReuse = await appPool.query(`
        SELECT current_setting('app.current_session_token_hash', true) AS session_hash,
               current_setting('app.current_organization_id', true) AS organization_id
      `);
      assert.ok(afterReuse.rows[0].session_hash === null || afterReuse.rows[0].session_hash === "");
      assert.ok(afterReuse.rows[0].organization_id === null || afterReuse.rows[0].organization_id === "");
    });

    await t.test("expired and revoked sessions cannot authenticate", async () => {
      for (const hash of [expiredHash, revokedHash]) {
        const result = await appPool.query("SELECT * FROM worksphere_auth.authenticate_session($1)", [hash]);
        assert.equal(result.rowCount, 0);
      }
    });

    await t.test("registration, login, /me, and logout use the least-privilege runtime role", async (inner) => {
      const app = express();
      app.use(express.json());
      app.use("/api/v1/auth", createAuthRouter({
        pool: authPool, nodeEnv: "test", corsOrigins: ["http://security.test"],
        ticketKey: testTicketKey, ticketKeyId: authTicketKeyId, ticketAudience: authTicketAudience,
        createLoginTicketFn: (fields) => {
          const ticket = createLoginTicket(fields);
          testTicketNonceDigests.push(createHash("sha256").update(Buffer.from(ticket.nonceHex, "hex")).digest());
          issuedLoginTickets.push({ ...ticket, userId: fields.userId, tokenHash: fields.tokenHash });
          return ticket;
        }
      }));
      const server = createServer(app);
      await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
      inner.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
      const origin = "http://security.test";
      const base = `http://127.0.0.1:${server.address().port}/api/v1/auth`;
      const registered = await sendJson(`${base}/register`, "POST", origin, {
        name: "Integration User", email: authEmail, password: "integration password"
      });
      assert.equal(registered.status, 201);
      assert.equal("password_hash" in registered.body.user, false);
      const cookie = registered.cookie;
      assert.ok(cookie);
      const me = await sendJson(`${base}/me`, "GET", origin, undefined, cookie);
      assert.equal(me.status, 200);
      const loggedOut = await sendJson(`${base}/logout`, "POST", origin, {}, cookie);
      assert.equal(loggedOut.status, 204);
      const rejectedMe = await sendJson(`${base}/me`, "GET", origin, undefined, cookie);
      assert.equal(rejectedMe.status, 401);
      const loggedIn = await sendJson(`${base}/login`, "POST", origin, {
        email: authEmail, password: "integration password"
      });
      assert.equal(loggedIn.status, 200);
      assert.equal("password_hash" in loggedIn.body.user, false);
      const loginCookieToken = loggedIn.cookie?.split("=")[1];
      assert.match(loginCookieToken ?? "", /^[A-Za-z0-9_-]{43}$/);
      assert.equal(
        JSON.stringify(loggedIn.body).includes(loginCookieToken),
        false,
        "the response body must not expose the raw session token issued in the cookie"
      );
      const persistedSession = await adminPool.query(
        "SELECT count(*)::integer AS count FROM public.user_sessions WHERE token_hash = $1",
        [digestSessionToken(loginCookieToken)]
      );
      assert.equal(persistedSession.rows[0].count, 1, "database stores the token digest for the login session");

      const ticket = issuedLoginTickets.at(-1);
      const ticketParams = [ticket.userId, ticket.tokenHash, ticket.audience, ticket.expiresAtMs, ticket.nonceHex, ticket.keyId, ticket.mac];
      const ticketSql = "SELECT worksphere_auth.create_login_session_ticket($1, $2, $3, $4, $5, $6, $7)";
      const wrongAudienceTokenHash = createHash("sha256").update(randomBytes(32)).digest();
      const wrongAudienceTicket = createLoginTicket({
        userId: ticket.userId,
        tokenHash: wrongAudienceTokenHash,
        audience: `worksphere:other-environment:${authExpectedDatabase}`,
        keyId: ticket.keyId,
        key: testTicketKey
      });
      assert.notEqual(wrongAudienceTicket.audience, authTicketAudience);
      await assert.rejects(authPool.query(ticketSql, [ticket.userId, wrongAudienceTokenHash, wrongAudienceTicket.audience, wrongAudienceTicket.expiresAtMs, wrongAudienceTicket.nonceHex, wrongAudienceTicket.keyId, wrongAudienceTicket.mac]),
        (error) => error.code === "28000", "a validly signed ticket for a different audience must fail in PostgreSQL");
      await assert.rejects(authPool.query(ticketSql, ticketParams), (error) => error.code === "28000",
        "a consumed one-use ticket must be rejected on replay");
      await assert.rejects(appPool.query(ticketSql, ticketParams), (error) => error.code === "42501",
        "the business role must not execute the auth-only session function");
    });
  } finally {
    const cleanupErrors = [];
    if (targetVerified) {
      const cleanupOperations = [
        () => testTicketKeyProvisioned
          ? adminPool.query(`
              DELETE FROM worksphere_auth.login_ticket_keys
              WHERE key_id = $1 AND key_bytes = $2 AND environment_id = $3
                AND database_identity = $4 AND audience = $5
                AND enabled = true AND valid_until IS NULL
            `, [authTicketKeyId, testTicketKey, authEnvironmentId, authExpectedDatabase, authTicketAudience])
          : Promise.resolve(),
        () => adminPool.query("DELETE FROM public.organizations WHERE slug = ANY($1::text[])", [[orgSlugA, orgSlugB]]),
        () => adminPool.query("DELETE FROM public.users WHERE email = ANY($1::text[])", [[emailA, emailB, authEmail]]),
        () => testTicketNonceDigests.length
          ? adminPool.query("DELETE FROM worksphere_auth.login_ticket_nonces WHERE nonce_hash = ANY($1::bytea[])", [testTicketNonceDigests])
          : Promise.resolve()
      ];
      for (const cleanup of cleanupOperations) {
        try { await cleanup(); } catch (error) { cleanupErrors.push(error); }
      }
    }
    const closeResults = await Promise.allSettled([appPool, authPool, adminPool].filter(Boolean).map((pool) => pool.end()));
    for (const result of closeResults) if (result.status === "rejected") cleanupErrors.push(result.reason);
    testTicketKey.fill(0);
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "One or more local PostgreSQL security-test cleanup actions failed.");
  }
});

function sendJson(url, method, origin, body, cookie) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Origin: origin };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.length);
    }
    if (cookie) headers.Cookie = cookie;
    const request = httpRequest({ hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, method, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsedBody;
        try { parsedBody = text ? JSON.parse(text) : undefined; } catch { parsedBody = undefined; }
        const setCookie = response.headers["set-cookie"]?.[0];
        resolve({ status: response.statusCode, body: parsedBody, cookie: setCookie?.split(";")[0] });
      });
    });
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function createIdentityCheckedPool(pool, expectedIdentity) {
  async function connect() {
    const client = await pool.connect();
    try {
      await verifyDatabaseIdentity(client, expectedIdentity);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  }
  return {
    connect,
    async query(...args) {
      const client = await connect();
      try { return await client.query(...args); }
      finally { client.release(); }
    },
    async verify() {
      const client = await connect();
      client.release();
    },
    end() { return pool.end(); }
  };
}
