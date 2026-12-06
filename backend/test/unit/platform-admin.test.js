import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPlatformAdminMiddleware } from "../../src/middleware/require-platform-admin.js";
import { createPlatformRouter } from "../../src/routes/platform.js";

const sessionTokenHash = "a".repeat(64);
const here = path.dirname(fileURLToPath(import.meta.url));
const migration = await readFile(path.resolve(here, "../../../database/migrations/0005_organization_discovery_platform_admin.sql"), "utf8");

function fakePool(isAdmin = true, fail = false) {
  const calls = [];
  const releases = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql: String(sql).trim(), params });
      if (fail) throw new Error("private database error");
      if (String(sql).includes("is_current_platform_admin")) return { rows: [{ is_platform_admin: isAdmin }] };
      return { rows: [] };
    },
    release(error) { releases.push(error ?? null); }
  };
  return { calls, releases, pool: { async connect() { return client; } } };
}

function responseRecorder() {
  return {
    statusCode: null,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test("platform-admin middleware authorizes only from the session-backed database function", async () => {
  const fake = fakePool(true);
  const middleware = createPlatformAdminMiddleware({ pool: fake.pool });
  const request = {
    auth: { userId: "validated-id", sessionTokenHash },
    body: { userId: "forged-admin-id", isPlatformAdmin: true },
    query: { userId: "forged-admin-id", role: "platform_admin" }
  };
  const response = responseRecorder();
  let proceeded = false;
  await middleware(request, response, () => { proceeded = true; });

  assert.equal(proceeded, true);
  assert.equal(request.isPlatformAdmin, true);
  assert.equal(fake.calls.some(({ sql, params }) => sql.includes("set_config('app.current_session_token_hash'") && params[0] === sessionTokenHash), true);
  const check = fake.calls.find(({ sql }) => sql.includes("is_current_platform_admin"));
  assert.ok(check);
  assert.deepEqual(check.params, [], "authorization function does not accept an identity supplied by the caller");
  assert.equal(fake.releases[0], null);
});

test("ordinary organization roles are denied when the database platform-admin check is false", async () => {
  for (const role of ["owner", "admin", "manager", "member"]) {
    const fake = fakePool(false);
    const middleware = createPlatformAdminMiddleware({ pool: fake.pool });
    const request = { auth: { userId: "organization-user", sessionTokenHash }, membershipRole: role };
    const response = responseRecorder();
    let proceeded = false;
    await middleware(request, response, () => { proceeded = true; });
    assert.equal(proceeded, false, `${role} is not platform-admin authorization`);
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.body, { error: { code: "FORBIDDEN", message: "Platform administrator access required" } });
  }
});

test("platform-admin middleware rejects absent authenticated session context", async () => {
  let connects = 0;
  const middleware = createPlatformAdminMiddleware({ pool: { async connect() { connects++; } } });
  const response = responseRecorder();
  await middleware({ body: { userId: "attacker" } }, response, () => assert.fail("must not proceed"));
  assert.equal(response.statusCode, 401);
  assert.equal(connects, 0);
});

test("platform-admin database failures return a generic unavailable response", async () => {
  const fake = fakePool(true, true);
  const middleware = createPlatformAdminMiddleware({ pool: fake.pool });
  const response = responseRecorder();
  await middleware({ auth: { sessionTokenHash } }, response, () => assert.fail("must not proceed"));
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: { code: "AUTHORIZATION_UNAVAILABLE", message: "Authorization is temporarily unavailable" } });
  assert.equal(JSON.stringify(response.body).includes("private database error"), false);
  assert.ok(fake.releases[0]);
});

test("GET /me platform status authenticates before checking the grant and returns only minimal status", async () => {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      const statement = String(sql).trim();
      calls.push({ statement, params });
      if (statement.includes("authenticate_session")) {
        return { rows: [{ user_id: "session-user", session_id: "session-1", email: "person@example.test", full_name: "Person", created_at: new Date() }] };
      }
      if (statement.includes("is_current_platform_admin")) return { rows: [{ is_platform_admin: true }] };
      return { rows: [] };
    },
    release() {}
  };
  const router = createPlatformRouter({ pool: { async query(sql, params) { return client.query(sql, params); }, async connect() { return client; } }, nodeEnv: "test" });
  const route = router.stack.find((layer) => layer.route?.path === "/me")?.route;
  assert.ok(route);
  assert.deepEqual(route.stack.map((layer) => layer.handle.name), ["authenticate", "requirePlatformAdmin", "platformStatus"]);

  const response = responseRecorder();
  const request = { headers: { cookie: `__Host-worksphere_session=${"S".repeat(43)}` } };
  const [authenticate, requirePlatformAdmin, handler] = route.stack.map((layer) => layer.handle);
  let adminPromise;
  let handlerPromise;
  await authenticate(request, response, () => { adminPromise = requirePlatformAdmin(request, response, () => { handlerPromise = handler(request, response); }); });
  await adminPromise;
  await handlerPromise;

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { platformAdmin: true });
  assert.ok(calls.findIndex(({ statement }) => statement.includes("authenticate_session")) <
    calls.findIndex(({ statement }) => statement.includes("is_current_platform_admin")));
  assert.equal(JSON.stringify(response.body).includes("user_id"), false);
});

test("GET /me denies a non-admin and unauthenticated caller without trusting request roles", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      const statement = String(sql).trim();
      calls.push(statement);
      if (statement.includes("authenticate_session")) return { rows: [{ user_id: "ordinary-user", session_id: "session-2" }] };
      if (statement.includes("is_current_platform_admin")) return { rows: [{ is_platform_admin: false }] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async query(sql, params) { return client.query(sql, params); }, async connect() { return client; } };
  const router = createPlatformRouter({ pool, nodeEnv: "test" });
  const route = router.stack.find((layer) => layer.route?.path === "/me").route;
  const [authenticate, requirePlatformAdmin, handler] = route.stack.map((layer) => layer.handle);
  const ordinaryResponse = responseRecorder();
  const ordinaryRequest = {
    headers: { cookie: `__Host-worksphere_session=${"S".repeat(43)}` },
    body: { role: "platform_admin" },
    query: { userId: "forged-admin" }
  };
  let ordinaryPromise;
  await authenticate(ordinaryRequest, ordinaryResponse, () => { ordinaryPromise = requirePlatformAdmin(ordinaryRequest, ordinaryResponse, () => handler(ordinaryRequest, ordinaryResponse)); });
  await ordinaryPromise;
  assert.equal(ordinaryResponse.statusCode, 403);

  const unauthenticatedResponse = responseRecorder();
  const adminChecksBefore = calls.filter((statement) => statement.includes("is_current_platform_admin")).length;
  await authenticate({ headers: {}, body: { role: "platform_admin" } }, unauthenticatedResponse, () => assert.fail("authentication must run first"));
  assert.equal(unauthenticatedResponse.statusCode, 401);
  assert.equal(calls.filter((statement) => statement.includes("is_current_platform_admin")).length, adminChecksBefore);
});

test("migration keeps platform-admin records private and preserves FORCE RLS", () => {
  assert.match(migration, /CREATE TABLE worksphere_auth\.platform_admin_grants/);
  assert.match(migration, /ALTER TABLE worksphere_auth\.platform_admin_grants ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /ALTER TABLE worksphere_auth\.platform_admin_grants FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /CREATE POLICY platform_admin_grants_migrator_only[\s\S]*?FOR ALL TO worksphere_migrator[\s\S]*?USING \(true\)[\s\S]*?WITH CHECK \(true\)/);
  assert.match(migration, /REVOKE ALL ON TABLE worksphere_auth\.platform_admin_grants FROM PUBLIC, worksphere_app, worksphere_authn/);
  assert.doesNotMatch(migration, /GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL)[\s\S]{0,120}platform_admin_grants[\s\S]{0,100}TO worksphere_app/i);
  assert.match(migration, /grant_reference text NOT NULL/);
  assert.match(migration, /revocation_reference text/);
  assert.match(migration, /owner_policy_count <> 3/);
  assert.ok(migration.indexOf("$preconditions$;") < migration.indexOf("CREATE TABLE worksphere_auth.platform_admin_grants"));
  assert.doesNotMatch(migration, /ALTER TABLE public\.(?:organizations|users|organization_memberships|user_sessions)/i);
  assert.doesNotMatch(migration, /DROP POLICY/i);
});

test("authorization functions derive actor without identity arguments and have restricted grants", () => {
  for (const functionName of ["list_current_organizations", "is_current_platform_admin"]) {
    const start = migration.indexOf(`CREATE FUNCTION worksphere_auth.${functionName}()`);
    assert.ok(start >= 0, `${functionName} has no caller identity arguments`);
    const end = migration.indexOf("$function$;", start) + "$function$;".length;
    const definition = migration.slice(start, end);
    assert.match(definition, /SECURITY DEFINER/);
    assert.match(definition, /SET search_path = pg_catalog, pg_temp/);
    assert.match(definition, /SET row_security = on/);
    assert.match(definition, /worksphere_auth\.current_actor_id\(\)/);
    assert.match(migration, new RegExp(`ALTER FUNCTION worksphere_auth\\.${functionName}\\(\\) OWNER TO worksphere_migrator`));
    assert.match(migration, new RegExp(`REVOKE ALL ON FUNCTION worksphere_auth\\.${functionName}\\(\\) FROM PUBLIC, worksphere_app, worksphere_authn`));
    assert.match(migration, new RegExp(`GRANT EXECUTE ON FUNCTION worksphere_auth\\.${functionName}\\(\\) TO worksphere_app`));
  }
  const discovery = migration.slice(migration.indexOf("CREATE FUNCTION worksphere_auth.list_current_organizations()"), migration.indexOf("$function$;", migration.indexOf("CREATE FUNCTION worksphere_auth.list_current_organizations()")));
  assert.match(discovery, /FROM public\.organization_memberships/);
  assert.match(discovery, /JOIN public\.organizations/);
  assert.match(discovery, /WHERE membership\.user_id = worksphere_auth\.current_actor_id\(\)/);
  assert.match(migration, /WHERE admin_grant\.user_id = worksphere_auth\.current_actor_id\(\)[\s\S]*?AND admin_grant\.revoked_at IS NULL/);
  assert.doesNotMatch(migration, /CREATE FUNCTION worksphere_auth\.(?:list_current_organizations|is_current_platform_admin)\([^)]*user_id/i);
});
