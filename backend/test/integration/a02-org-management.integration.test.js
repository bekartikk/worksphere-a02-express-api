import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createBusinessApp } from "../../src/app.js";
import { digestSessionToken } from "../../src/auth/sessions.js";
import { checksumMigration, resolveLoopbackDatabaseConfig } from "../../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity } from "../../src/db/destination-identity.js";
import {
  buildA02HttpCleanupOperations,
  createA02HttpFixtureLedger,
  createIdentityCheckedPool,
  rememberA02HttpFixture
} from "../a02-http-integration-safety.js";

const enabled = process.env.WORKSPHERE_RUN_A02_ORG_MGMT_INTEGRATION === "1";
const localTest = enabled ? test : (name, callback) => test(name, {
  skip: "set WORKSPHERE_RUN_A02_ORG_MGMT_INTEGRATION=1 only after provisioning an empty disposable worksphere_a02_org_mgmt_test_<32-hex> PostgreSQL 17 database with migrations 0001-0014"
}, callback);

const APPROVED_DB_PATTERN = /^worksphere_a02_org_mgmt_test_[0-9a-f]{32}$/;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const allowedOrigin = "http://127.0.0.1:3100";

async function resolveStage2Targets() {
  if (!enabled) throw new Error("WORKSPHERE_RUN_A02_ORG_MGMT_INTEGRATION=1 is required.");
  const databaseName = process.env.WORKSPHERE_A02_ORG_MGMT_TEST_EXPECTED_DATABASE;
  if (typeof databaseName !== "string" || !APPROVED_DB_PATTERN.test(databaseName)) {
    throw new Error("Requires uniquely named worksphere_a02_org_mgmt_test_<32-hex> database.");
  }
  const serverAddress = process.env.WORKSPHERE_A02_ORG_MGMT_TEST_SERVER_ADDRESS;
  const serverPort = Number(process.env.WORKSPHERE_A02_ORG_MGMT_TEST_SERVER_PORT);
  const localInstanceId = process.env.WORKSPHERE_A02_ORG_MGMT_TEST_INSTANCE_ID;

  const appIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_app", serverAddress, serverPort, localInstanceId
  });
  const migratorIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_migrator", serverAddress, serverPort, localInstanceId
  });
  const appConfig = await resolveLoopbackDatabaseConfig(process.env.WORKSPHERE_A02_ORG_MGMT_TEST_DATABASE_URL);
  const migratorConfig = await resolveLoopbackDatabaseConfig(process.env.WORKSPHERE_A02_ORG_MGMT_TEST_MIGRATOR_DATABASE_URL);

  if (appConfig.host !== serverAddress || migratorConfig.host !== serverAddress ||
      Number(appConfig.port ?? 5432) !== serverPort || Number(migratorConfig.port ?? 5432) !== serverPort ||
      appConfig.database !== databaseName || migratorConfig.database !== databaseName ||
      appConfig.user !== "worksphere_app" || migratorConfig.user !== "worksphere_migrator") {
    throw new Error("Connection URLs do not match isolated Stage 2 loopback target.");
  }
  return { appConfig, migratorConfig, appIdentity, migratorIdentity, databaseName };
}

async function startHttpServer(t, app) {
  const server = createServer(app);
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (err) => err ? reject(err) : resolve()));
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

function sendHttp(baseUrl, reqPath, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(reqPath, baseUrl);
    const reqHeaders = { ...headers };
    if (body !== undefined && reqHeaders["Content-Length"] === undefined) {
      reqHeaders["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = httpRequest({
      hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`,
      method, headers: reqHeaders
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        if (text) { try { json = JSON.parse(text); } catch { json = null; } }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function insertUser(migratorPool, ledger, email, fullName) {
  const res = await migratorPool.query(
    `INSERT INTO public.users (email, password_hash, full_name) VALUES ($1, $2, $3) RETURNING id, email`,
    [email.toLowerCase(), "test-password-hash-placeholder", fullName]
  );
  return rememberA02HttpFixture(ledger, "users", res.rows[0]);
}

async function insertMembership(migratorPool, ledger, organizationId, userId, role) {
  await migratorPool.query(
    `INSERT INTO public.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3::public.membership_role)`,
    [organizationId, userId, role]
  );
  return rememberA02HttpFixture(ledger, "memberships", { organizationId, userId });
}

async function insertSession(migratorPool, ledger, userId) {
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = digestSessionToken(rawToken);
  const res = await migratorPool.query(
    `INSERT INTO public.user_sessions (user_id, token_hash, expires_at)
     VALUES ($1, $2, pg_catalog.statement_timestamp() + INTERVAL '1 hour') RETURNING id, user_id`,
    [userId, tokenHash]
  );
  rememberA02HttpFixture(ledger, "sessions", { id: res.rows[0].id, userId });
  return { rawToken, cookie: `__Host-worksphere_session=${rawToken}` };
}

localTest("Migration 0013 and organization creation/member management APIs enforce RBAC, last-owner concurrency, and cascades", async (t) => {
  const target = await resolveStage2Targets();
  const ledger = createA02HttpFixtureLedger();
  let rawAppPool;
  let rawMigratorPool;
  let appPool;
  let migratorPool;
  let primaryFailure;

  try {
    const { Pool } = pg;
    rawAppPool = new Pool({ ...target.appConfig, max: 6 });
    rawMigratorPool = new Pool({ ...target.migratorConfig, max: 1 });
    appPool = createIdentityCheckedPool(rawAppPool, target.appIdentity);
    migratorPool = createIdentityCheckedPool(rawMigratorPool, target.migratorIdentity);

    // 1. Pre-flight: PG 17, migrations 0001-0013 + checksums, 0013 SECURITY DEFINER functions & grants
    const versionRes = await migratorPool.query("SELECT pg_catalog.current_setting('server_version_num')::integer AS version");
    assert.ok(versionRes.rows[0].version >= 170000 && versionRes.rows[0].version < 180000, "Requires PostgreSQL 17");

    const expectedMigrations = [
      ["0001", "database/migrations/0001_identity_and_tenants.sql"],
      ["0002", "database/migrations/0002_membership_access_policies.sql"],
      ["0003", "database/migrations/0003_global_user_sessions.sql"],
      ["0004", "database/migrations/0004_secure_runtime_access.sql"],
      ["0005", "database/migrations/0005_organization_discovery_platform_admin.sql"],
      ["0006", "database/migrations/0006_task_management.sql"],
      ["0007", "database/migrations/0007_organization_invitations_and_teams.sql"],
      ["0008", "database/migrations/0008_fix_accept_invitation_returning.sql"],
      ["0009", "database/migrations/0009_session_refresh_tokens.sql"],
      ["0010", "database/migrations/0010_worker_outbox_access.sql"],
      ["0011", "database/migrations/0011_tenant_integrations.sql"],
      ["0012", "database/migrations/0012_refresh_token_lock_time_correction.sql"],
      ["0013", "database/migrations/0013_organization_management_functions.sql"],
      ["0014", "database/migrations/0014_fix_create_organization_slug_conflict.sql"]
    ];
    const migRes = await migratorPool.query("SELECT version, name, checksum FROM worksphere_meta.schema_migrations ORDER BY version");
    assert.equal(migRes.rows.length, expectedMigrations.length);
    for (let i = 0; i < expectedMigrations.length; i++) {
      const [v, file] = expectedMigrations[i];
      assert.equal(migRes.rows[i].version, v);
      assert.equal(migRes.rows[i].name, path.basename(file));
      const expectedChecksum = checksumMigration(await readFile(path.join(root, file), "utf8"));
      assert.equal(migRes.rows[i].checksum.trim(), expectedChecksum);
    }

    const fnCheck = await migratorPool.query(`
      SELECT p.proname, r.rolname AS owner_name, p.prosecdef, p.proconfig,
             p.proacl IS NOT NULL AS has_explicit_acl,
             pg_catalog.has_function_privilege('worksphere_app', p.oid, 'EXECUTE') AS app_exec,
             pg_catalog.has_function_privilege('worksphere_authn', p.oid, 'EXECUTE') AS authn_exec,
             EXISTS (
               SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl
               WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
             ) AS public_exec,
             EXISTS (
               SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl
               WHERE acl.privilege_type = 'EXECUTE'
                 AND acl.grantee NOT IN (
                   p.proowner,
                   (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app')
                 )
             ) AS unexpected_exec
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'worksphere_auth'
        AND p.proname IN ('create_organization', 'update_organization_member_role', 'remove_organization_member')
    `);
    assert.equal(fnCheck.rowCount, 3);
    for (const fn of fnCheck.rows) {
      assert.equal(fn.owner_name, "worksphere_migrator");
      assert.equal(fn.prosecdef, true);
      assert.equal(fn.has_explicit_acl, true);
      assert.equal(fn.app_exec, true);
      assert.equal(fn.authn_exec, false);
      assert.equal(fn.public_exec, false);
      assert.equal(fn.unexpected_exec, false);
      assert.ok(fn.proconfig.includes("row_security=on"));
    }

    // 2. Fixtures
    const marker = randomUUID().slice(0, 8);
    const owner1 = await insertUser(migratorPool, ledger, `owner1-${marker}@example.test`, "Owner One");
    const owner2 = await insertUser(migratorPool, ledger, `owner2-${marker}@example.test`, "Owner Two");
    const admin = await insertUser(migratorPool, ledger, `admin-${marker}@example.test`, "Admin User");
    const member1 = await insertUser(migratorPool, ledger, `member1-${marker}@example.test`, "Member One");
    const member2 = await insertUser(migratorPool, ledger, `member2-${marker}@example.test`, "Member Two");
    const outsider = await insertUser(migratorPool, ledger, `outsider-${marker}@example.test`, "Outsider");

    const owner1Session = await insertSession(migratorPool, ledger, owner1.id);
    const owner2Session = await insertSession(migratorPool, ledger, owner2.id);
    const adminSession = await insertSession(migratorPool, ledger, admin.id);
    const member1Session = await insertSession(migratorPool, ledger, member1.id);
    const member2Session = await insertSession(migratorPool, ledger, member2.id);
    const outsiderSession = await insertSession(migratorPool, ledger, outsider.id);

    const app = createBusinessApp({
      pool: appPool,
      nodeEnv: "test",
      corsOrigins: [allowedOrigin],
      authServiceOrigin: "https://auth.example.invalid",
      trustedProxyAddresses: ["127.0.0.1"],
      checkDatabaseFn: async () => { await appPool.query("SELECT 1"); }
    });
    const baseUrl = await startHttpServer(t, app);
    const jsonHeaders = (session) => ({
      Cookie: session.cookie,
      "Content-Type": "application/json",
      Origin: allowedOrigin
    });

    // 3. Organization Creation
    assert.equal((await sendHttp(baseUrl, "/api/v1/organizations", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: allowedOrigin },
      body: JSON.stringify({ name: "No Auth", slug: `noauth-${marker}` })
    })).status, 401);

    assert.equal((await sendHttp(baseUrl, "/api/v1/organizations", {
      method: "POST", headers: jsonHeaders(owner1Session),
      body: JSON.stringify({ name: "Bad", slug: "Invalid Slug!" })
    })).status, 400);

    const slug = `org-${marker}`;
    const createdOrgRes = await sendHttp(baseUrl, "/api/v1/organizations", {
      method: "POST", headers: jsonHeaders(owner1Session),
      body: JSON.stringify({ name: "Stage 2 Org", slug })
    });
    assert.equal(createdOrgRes.status, 201);
    const orgId = createdOrgRes.json.organization.id;
    assert.equal(createdOrgRes.json.organization.role, "owner");
    rememberA02HttpFixture(ledger, "organizations", { id: orgId, slug });
    rememberA02HttpFixture(ledger, "memberships", { organizationId: orgId, userId: owner1.id });

    assert.equal((await sendHttp(baseUrl, "/api/v1/organizations", {
      method: "POST", headers: jsonHeaders(owner2Session),
      body: JSON.stringify({ name: "Dup Org", slug })
    })).status, 409);

    // Add additional members + a team membership for cascade testing
    await insertMembership(migratorPool, ledger, orgId, owner2.id, "owner");
    await insertMembership(migratorPool, ledger, orgId, admin.id, "admin");
    await insertMembership(migratorPool, ledger, orgId, member1.id, "member");
    await insertMembership(migratorPool, ledger, orgId, member2.id, "member");

    const teamRes = await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/teams`, {
      method: "POST", headers: jsonHeaders(owner1Session), body: JSON.stringify({ name: `Team ${marker}` })
    });
    assert.equal(teamRes.status, 201);
    const teamId = teamRes.json.team.id;
    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/teams/${teamId}/members`, {
      method: "POST", headers: jsonHeaders(owner1Session), body: JSON.stringify({ userId: member1.id, role: "member" })
    })).status, 201);

    // 4. Member Role Management
    const promoteRes = await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${member1.id}`, {
      method: "PATCH", headers: jsonHeaders(owner1Session), body: JSON.stringify({ role: "manager" })
    });
    assert.equal(promoteRes.status, 200);
    assert.equal(promoteRes.json.member.role, "manager");

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${owner1.id}`, {
      method: "PATCH", headers: jsonHeaders(adminSession), body: JSON.stringify({ role: "member" })
    })).status, 403);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${member2.id}`, {
      method: "PATCH", headers: jsonHeaders(adminSession), body: JSON.stringify({ role: "admin" })
    })).status, 403);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${member2.id}`, {
      method: "PATCH", headers: jsonHeaders(member1Session), body: JSON.stringify({ role: "manager" })
    })).status, 403);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${outsider.id}`, {
      method: "PATCH", headers: jsonHeaders(owner1Session), body: JSON.stringify({ role: "member" })
    })).status, 404);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${member1.id}`, {
      method: "PATCH", headers: jsonHeaders(outsiderSession), body: JSON.stringify({ role: "member" })
    })).status, 404);

    // 5. Member Removal + Team Cascade + Self-Leave
    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${owner1.id}`, {
      method: "DELETE", headers: jsonHeaders(adminSession)
    })).status, 403);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${member1.id}`, {
      method: "DELETE", headers: jsonHeaders(owner1Session)
    })).status, 204);

    const tmAfter = await migratorPool.query(
      "SELECT count(*)::integer AS cnt FROM public.team_memberships WHERE organization_id = $1 AND user_id = $2",
      [orgId, member1.id]
    );
    assert.equal(tmAfter.rows[0].cnt, 0, "Dependent team_memberships must cascade-delete");

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${member2.id}`, {
      method: "DELETE", headers: jsonHeaders(member2Session)
    })).status, 204);

    // 6. Concurrent Last-Owner Protection (owner1 + owner2 both attempt to demote/remove each other)
    const [r1, r2] = await Promise.all([
      sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${owner1.id}`, {
        method: "PATCH", headers: jsonHeaders(owner2Session), body: JSON.stringify({ role: "admin" })
      }),
      sendHttp(baseUrl, `/api/v1/organizations/${orgId}/members/${owner2.id}`, {
        method: "DELETE", headers: jsonHeaders(owner1Session)
      })
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.ok(
      (statuses[0] === 200 || statuses[0] === 204) && (statuses[1] === 409 || statuses[1] === 403 || statuses[1] === 404),
      `Expected one concurrent owner mutation to succeed and the second to be rejected, got ${r1.status} and ${r2.status}`
    );

    const ownersLeft = await migratorPool.query(
      "SELECT count(*)::integer AS cnt FROM public.organization_memberships WHERE organization_id = $1 AND role = 'owner'::public.membership_role",
      [orgId]
    );
    assert.equal(ownersLeft.rows[0].cnt, 1, "Organization must always retain at least one owner");
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    if (migratorPool) {
      try {
        for (const op of buildA02HttpCleanupOperations(ledger)) {
          await migratorPool.query(op.sql, op.params);
        }
      } catch (cleanupError) {
        if (!primaryFailure) throw cleanupError;
      }
    }
    await rawAppPool?.end().catch(() => {});
    await rawMigratorPool?.end().catch(() => {});
  }
});
