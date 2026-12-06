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
import { checksumMigration } from "../../src/db/migration-runner.js";
import {
  buildA02HttpCleanupOperations,
  createA02HttpFixtureLedger,
  createIdentityCheckedPool,
  isA02HttpIntegrationEnabled,
  rememberA02HttpFixture,
  resolveA02HttpIntegrationTargets
} from "../a02-http-integration-safety.js";

const enabled = isA02HttpIntegrationEnabled();
const localTest = enabled ? test : (name, callback) => test(name, {
  skip: "set WORKSPHERE_RUN_A02_HTTP_INTEGRATION=1 only after provisioning an empty disposable worksphere_a02_http_test_<32-hex> PostgreSQL 17 database with migrations 0001-0008"
}, callback);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const allowedOrigin = "http://127.0.0.1:3100";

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
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: reqHeaders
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

async function insertOrganization(migratorPool, ledger, slug) {
  const res = await migratorPool.query(
    `INSERT INTO public.organizations (name, slug) VALUES ($1, $2) RETURNING id, slug`,
    [`Org ${slug}`, slug]
  );
  return rememberA02HttpFixture(ledger, "organizations", res.rows[0]);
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
     VALUES ($1, $2, pg_catalog.statement_timestamp() + INTERVAL '1 hour')
     RETURNING id, user_id`,
    [userId, tokenHash]
  );
  rememberA02HttpFixture(ledger, "sessions", { id: res.rows[0].id, userId });
  return { rawToken, cookie: `__Host-worksphere_session=${rawToken}` };
}

localTest("A02 Express HTTP routes enforce tenant isolation, RBAC, validation, optimistic locking, and safe errors against PostgreSQL", async (t) => {
  const target = await resolveA02HttpIntegrationTargets({
    appUrl: process.env.WORKSPHERE_A02_HTTP_TEST_DATABASE_URL,
    migratorUrl: process.env.WORKSPHERE_A02_HTTP_TEST_MIGRATOR_DATABASE_URL
  });

  const ledger = createA02HttpFixtureLedger();
  let rawAppPool;
  let rawMigratorPool;
  let appPool;
  let migratorPool;
  let primaryFailure;

  try {
    const { Pool } = pg;
    rawAppPool = new Pool({ ...target.appConfig, max: 4 });
    rawMigratorPool = new Pool({ ...target.migratorConfig, max: 1 });
    appPool = createIdentityCheckedPool(rawAppPool, target.appIdentity);
    migratorPool = createIdentityCheckedPool(rawMigratorPool, target.migratorIdentity);

    // Pre-flight 1: PostgreSQL 17
    const versionRes = await migratorPool.query(
      "SELECT pg_catalog.current_setting('server_version_num')::integer AS version"
    );
    assert.ok(versionRes.rows[0].version >= 170000 && versionRes.rows[0].version < 180000, "Requires PostgreSQL 17");

    // Pre-flight 2: Exact migrations 0001-0008 and full SHA-256 checksums
    const expectedMigrations = [
      ["0001", "database/migrations/0001_identity_and_tenants.sql"],
      ["0002", "database/migrations/0002_membership_access_policies.sql"],
      ["0003", "database/migrations/0003_global_user_sessions.sql"],
      ["0004", "database/migrations/0004_secure_runtime_access.sql"],
      ["0005", "database/migrations/0005_organization_discovery_platform_admin.sql"],
      ["0006", "database/migrations/0006_task_management.sql"],
      ["0007", "database/migrations/0007_organization_invitations_and_teams.sql"],
      ["0008", "database/migrations/0008_fix_accept_invitation_returning.sql"]
    ];
    const migRes = await migratorPool.query("SELECT version, name, checksum FROM worksphere_meta.schema_migrations ORDER BY version");
    assert.equal(
      migRes.rows.length,
      expectedMigrations.length,
      `Expected exactly ${expectedMigrations.length} migrations (0001-0008), got ${migRes.rows.length}`
    );
    const versions = new Map();
    for (const row of migRes.rows) {
      assert.ok(
        /^\d{4}$/.test(row.version) && Number(row.version) >= 1 && Number(row.version) <= 8,
        `Unexpected or out-of-scope migration version: ${row.version}`
      );
      assert.equal(versions.has(row.version), false, `Duplicate migration ledger entry: ${row.version}`);
      versions.set(row.version, { name: row.name, checksum: row.checksum.trim() });
    }
    for (const [v, file] of expectedMigrations) {
      const entry = versions.get(v);
      assert.ok(entry, `Migration ${v} must be applied before this suite`);
      assert.equal(entry.name, path.basename(file), `Unexpected migration name for ${v}: ${entry.name}`);
      const expectedChecksum = checksumMigration(await readFile(path.join(root, file), "utf8"));
      assert.equal(entry.checksum, expectedChecksum, `Checksum mismatch for migration ${v}`);
    }

    // Pre-flight 3: Restricted roles & zero memberships
    const rolesRes = await migratorPool.query(`
      SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolbypassrls, rolreplication
      FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])
    `, [["worksphere_app", "worksphere_authn", "worksphere_migrator"]]);
    assert.equal(rolesRes.rowCount, 3);
    for (const r of rolesRes.rows) {
      assert.equal(r.rolcanlogin, true);
      for (const flag of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolinherit", "rolbypassrls", "rolreplication"]) {
        assert.equal(r[flag], false, `${r.rolname} must have ${flag}=false`);
      }
    }
    const roleMembershipsRes = await migratorPool.query(`
      SELECT COUNT(*)::integer AS membership_count
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS target
        ON target.oid = membership.member OR target.oid = membership.roleid
      WHERE target.rolname = ANY($1::text[])
    `, [["worksphere_app", "worksphere_authn", "worksphere_migrator"]]);
    assert.equal(
      roleMembershipsRes.rows[0].membership_count,
      0,
      "Restricted WorkSphere roles must have zero pg_auth_members memberships"
    );

    // Pre-flight 4: FORCE RLS on all 13 public tables & empty disposable state
    const tables = [
      "organizations", "users", "organization_memberships", "user_sessions",
      "projects", "project_milestones", "tasks", "task_comments", "task_activity",
      "notification_outbox", "organization_invitations", "teams", "team_memberships"
    ];
    const rlsRes = await migratorPool.query(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
    `, [tables]);
    assert.equal(rlsRes.rowCount, tables.length);
    for (const row of rlsRes.rows) {
      assert.equal(row.relrowsecurity && row.relforcerowsecurity, true, `${row.relname} must have FORCE RLS`);
      const countRes = await migratorPool.query(`SELECT count(*) AS cnt FROM public.${row.relname}`);
      assert.equal(Number(countRes.rows[0].cnt), 0, `Refusing fixtures: public.${row.relname} is not empty`);
    }

    // Fixtures
    const marker = randomUUID().slice(0, 8);
    const orgA = await insertOrganization(migratorPool, ledger, `a02-http-a-${marker}`);
    const orgB = await insertOrganization(migratorPool, ledger, `a02-http-b-${marker}`);
    const ownerA = await insertUser(migratorPool, ledger, `owner-a-${marker}@example.test`, "Owner A");
    const adminA = await insertUser(migratorPool, ledger, `admin-a-${marker}@example.test`, "Admin A");
    const memberA = await insertUser(migratorPool, ledger, `member-a-${marker}@example.test`, "Member A");
    const inviteeA = await insertUser(migratorPool, ledger, `invitee-a-${marker}@example.test`, "Invitee A");
    const outsideB = await insertUser(migratorPool, ledger, `outside-b-${marker}@example.test`, "Outside B");

    await insertMembership(migratorPool, ledger, orgA.id, ownerA.id, "owner");
    await insertMembership(migratorPool, ledger, orgA.id, adminA.id, "admin");
    await insertMembership(migratorPool, ledger, orgA.id, memberA.id, "member");
    await insertMembership(migratorPool, ledger, orgB.id, outsideB.id, "owner");

    const ownerSession = await insertSession(migratorPool, ledger, ownerA.id);
    const adminSession = await insertSession(migratorPool, ledger, adminA.id);
    const memberSession = await insertSession(migratorPool, ledger, memberA.id);
    const inviteeSession = await insertSession(migratorPool, ledger, inviteeA.id);
    const outsideSession = await insertSession(migratorPool, ledger, outsideB.id);

    const app = createBusinessApp({
      pool: appPool,
      nodeEnv: "test",
      corsOrigins: [allowedOrigin],
      authServiceOrigin: "https://auth.example.invalid",
      trustedProxyAddresses: ["127.0.0.1"],
      checkDatabaseFn: async () => { await appPool.query("SELECT 1"); }
    });
    const baseUrl = await startHttpServer(t, app);

    const jsonHeaders = (session, includeOrigin = true) => ({
      Cookie: session.cookie,
      "Content-Type": "application/json",
      ...(includeOrigin ? { Origin: allowedOrigin } : {})
    });

    // 1. Health & Unauthenticated
    assert.equal((await sendHttp(baseUrl, "/api/v1/health/ready")).status, 200);
    assert.equal((await sendHttp(baseUrl, "/api/v1/organizations")).status, 401);

    // 2. Org discovery & members
    const orgList = await sendHttp(baseUrl, "/api/v1/organizations", { headers: { Cookie: ownerSession.cookie } });
    assert.equal(orgList.status, 200);
    assert.equal(orgList.json.organizations.length, 1);
    assert.equal(orgList.json.organizations[0].id, orgA.id);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/members`, {
      headers: { Cookie: ownerSession.cookie }
    })).status, 200);
    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/members`, {
      headers: { Cookie: memberSession.cookie }
    })).status, 403);

    // 3. Projects & Milestones + Origin / Validation / Cross-tenant
    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects`, {
      method: "POST", headers: jsonHeaders(ownerSession, false), body: JSON.stringify({ name: "No Origin" })
    })).status, 403);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects`, {
      method: "POST", headers: jsonHeaders(memberSession), body: JSON.stringify({ name: "Denied" })
    })).status, 403);

    const createdProj = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects`, {
      method: "POST", headers: jsonHeaders(ownerSession), body: JSON.stringify({ name: "Alpha", description: "Desc" })
    });
    assert.equal(createdProj.status, 201);
    const projectId = createdProj.json.project.id;

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects/${projectId}`, {
      headers: { Cookie: outsideSession.cookie }
    })).status, 404);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects/not-a-uuid`, {
      headers: { Cookie: ownerSession.cookie }
    })).status, 400);

    const createdMs = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects/${projectId}/milestones`, {
      method: "POST", headers: jsonHeaders(ownerSession), body: JSON.stringify({ name: "M1", position: 0 })
    });
    assert.equal(createdMs.status, 201);

    // 4. Tasks, optimistic version conflict, comments & activity
    const createdTask = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects/${projectId}/tasks`, {
      method: "POST",
      headers: jsonHeaders(ownerSession),
      body: JSON.stringify({ title: "T1", milestoneId: createdMs.json.milestone.id, assigneeUserId: memberA.id })
    });
    assert.equal(createdTask.status, 201);
    const taskId = createdTask.json.task.id;

    const memberStatusUpdate = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/tasks/${taskId}`, {
      method: "PATCH",
      headers: jsonHeaders(memberSession),
      body: JSON.stringify({ expectedVersion: 1, status: "in_progress" })
    });
    assert.equal(memberStatusUpdate.status, 200);
    assert.equal(memberStatusUpdate.json.task.version, 2);

    const staleUpdate = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/tasks/${taskId}`, {
      method: "PATCH",
      headers: jsonHeaders(ownerSession),
      body: JSON.stringify({ expectedVersion: 1, title: "Stale" })
    });
    assert.equal(staleUpdate.status, 409);
    assert.equal(staleUpdate.json.error.code, "TASK_VERSION_CONFLICT");
    assert.equal(staleUpdate.json.error.currentVersion, 2);

    const commentRes = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/tasks/${taskId}/comments`, {
      method: "POST", headers: jsonHeaders(memberSession), body: JSON.stringify({ body: "Checked" })
    });
    assert.equal(commentRes.status, 201);

    const activityRes = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/tasks/${taskId}/activity`, {
      headers: { Cookie: ownerSession.cookie }
    });
    assert.equal(activityRes.status, 200);
    assert.ok(activityRes.json.activity.length >= 2);

    // 5. Invitations & Teams
    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/invitations`, {
      method: "POST", headers: jsonHeaders(adminSession),
      body: JSON.stringify({ email: inviteeA.email, role: "owner" })
    })).status, 403);

    const invRes = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/invitations`, {
      method: "POST", headers: jsonHeaders(ownerSession),
      body: JSON.stringify({ email: inviteeA.email, role: "member" })
    });
    assert.equal(invRes.status, 201);

    const acceptRes = await sendHttp(baseUrl, "/api/v1/invitations/accept", {
      method: "POST", headers: jsonHeaders(inviteeSession),
      body: JSON.stringify({ token: invRes.json.acceptanceToken })
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.json.membership.organizationId, orgA.id);

    const teamRes = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/teams`, {
      method: "POST", headers: jsonHeaders(ownerSession), body: JSON.stringify({ name: "Core" })
    });
    assert.equal(teamRes.status, 201);
    const teamId = teamRes.json.team.id;

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/teams/${teamId}/members`, {
      method: "POST", headers: jsonHeaders(ownerSession),
      body: JSON.stringify({ userId: memberA.id, role: "member" })
    })).status, 201);

    assert.equal((await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/teams/${teamId}/members/${memberA.id}`, {
      method: "DELETE", headers: jsonHeaders(ownerSession)
    })).status, 204);

    // 6. Failure path: unavailable DB pool returns sanitized 503
    await rawAppPool.end();
    rawAppPool = null;
    const failedRes = await sendHttp(baseUrl, `/api/v1/organizations/${orgA.id}/projects`, {
      headers: { Cookie: ownerSession.cookie }
    });
    assert.equal(failedRes.status, 503);
    assert.equal(failedRes.json.error.code, "AUTHENTICATION_UNAVAILABLE");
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
