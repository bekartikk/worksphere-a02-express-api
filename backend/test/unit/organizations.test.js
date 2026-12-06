import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createOrganizationRouter } from "../../src/routes/organizations.js";
import { createOrganizationMembersRouter } from "../../src/routes/organization-members.js";

const token = "S".repeat(43);
const tokenHash = createHash("sha256").update(token, "utf8").digest();
const tokenHashHex = tokenHash.toString("hex");
const actorId = "f7052c31-21b3-4de5-9f5c-2d12e7a4db21";

function createFakePool({ organizations = [], authenticated = true, failDiscovery = false } = {}) {
  const calls = [];
  const releases = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql: String(sql).trim(), params });
      if (String(sql).includes("authenticate_session")) {
        return { rows: authenticated ? [{ user_id: actorId, session_id: "session-id", email: "member@example.test", full_name: "Member", created_at: new Date("2026-01-02T03:04:05.000Z") }] : [] };
      }
      if (String(sql).includes("list_current_organizations")) {
        if (failDiscovery) throw new Error("sensitive database detail");
        return { rows: organizations };
      }
      return { rows: [] };
    },
    release(error) { releases.push(error ?? null); }
  };
  return {
    calls,
    releases,
    pool: {
      async query(sql, params = []) {
        calls.push({ sql: String(sql).trim(), params });
        if (String(sql).includes("authenticate_session")) {
          return { rows: authenticated ? [{ user_id: actorId, session_id: "session-id", email: "member@example.test", full_name: "Member", created_at: new Date("2026-01-02T03:04:05.000Z") }] : [] };
        }
        return { rows: [] };
      },
      async connect() { return client; }
    }
  };
}

function getRoute(router) {
  const layer = router.stack.find((entry) => entry.route?.path === "/" && entry.route.methods.get);
  assert.ok(layer, "GET / route is registered");
  assert.equal(layer.route.stack.length, 2, "GET / requires authentication before its handler");
  assert.equal(layer.route.stack[0].handle.name, "authenticate");
  assert.equal(layer.route.stack[1].handle.name, "list");
  return layer.route.stack.map((entry) => entry.handle);
}

function responseRecorder() {
  return {
    statusCode: null,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

async function invokeGet(router, request) {
  const [authenticate, handler] = getRoute(router);
  const response = responseRecorder();
  let handlerPromise;
  await authenticate(request, response, () => { handlerPromise = handler(request, response); });
  if (handlerPromise) await handlerPromise;
  return response;
}

test("organization discovery requires a validated session and derives actor context from its cookie", async () => {
  const fake = createFakePool({ organizations: [{
    organization_id: "org-1", organization_name: "Example", organization_slug: "example", membership_role: "member",
    created_at: new Date("2026-02-03T04:05:06.000Z"), password_hash: "must-not-escape"
  }] });
  const router = createOrganizationRouter({ pool: fake.pool, nodeEnv: "test" });
  const response = await invokeGet(router, {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    query: { userId: "forged-user-id" },
    body: { userId: "forged-user-id" }
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { organizations: [{
    id: "org-1", name: "Example", slug: "example", role: "member",
    createdAt: "2026-02-03T04:05:06.000Z"
  }] });
  assert.equal(JSON.stringify(response.body).includes("must-not-escape"), false);
  const authenticationCall = fake.calls.find(({ sql }) => sql.includes("authenticate_session"));
  assert.deepEqual(authenticationCall.params, [tokenHash]);
  const contextCall = fake.calls.find(({ sql }) => sql.includes("app.current_session_token_hash"));
  assert.deepEqual(contextCall.params, [tokenHashHex]);
  assert.match(contextCall.sql, /set_config\('app\.current_session_token_hash', \$1, true\)/);
  const discoveryCall = fake.calls.find(({ sql }) => sql.includes("list_current_organizations"));
  assert.ok(discoveryCall);
  assert.deepEqual(discoveryCall.params, [], "database operation accepts no caller-selected user ID");
  assert.equal(fake.releases.length, 1);
  assert.equal(fake.releases[0], null);
});

test("unauthenticated organization discovery stops before context setup or organization query", async () => {
  const fake = createFakePool({ authenticated: false });
  const router = createOrganizationRouter({ pool: fake.pool, nodeEnv: "test" });
  const response = await invokeGet(router, { headers: {}, query: { userId: actorId } });
  assert.equal(response.statusCode, 401);
  assert.equal(response.body.error.code, "UNAUTHENTICATED");
  assert.equal(fake.calls.some(({ sql }) => sql.includes("set_config") || sql.includes("list_current_organizations")), false);
});

test("authenticated users without memberships receive an empty organization list", async () => {
  const fake = createFakePool();
  const router = createOrganizationRouter({ pool: fake.pool, nodeEnv: "test" });
  const response = await invokeGet(router, { headers: { cookie: `__Host-worksphere_session=${token}` } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { organizations: [] });
});

test("organization discovery database errors return a generic unavailable response", async () => {
  const fake = createFakePool({ failDiscovery: true });
  const router = createOrganizationRouter({ pool: fake.pool, nodeEnv: "test" });
  const response = await invokeGet(router, { headers: { cookie: `__Host-worksphere_session=${token}` } });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } });
  assert.equal(JSON.stringify(response.body).includes("sensitive database detail"), false);
});

const orgId = "11111111-1111-4111-8111-111111111111";
const targetUserId = "22222222-2222-4222-8222-222222222222";

function createMutationFakePool({
  authenticated = true,
  isMember = true,
  actorRole = "owner",
  createOutcome = "created",
  roleOutcome = "updated",
  removeOutcome = "removed",
  failDb = false
} = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      const text = String(sql).trim();
      calls.push({ sql: text, params });
      if (text.includes("is_current_member")) return { rows: [{ is_member: isMember }] };
      if (text.includes("FROM public.organization_memberships")) {
        return { rows: [{ role: actorRole, actor_id: actorId }] };
      }
      if (text.includes("worksphere_auth.create_organization")) {
        if (failDb) throw new Error("sensitive pg error");
        if (createOutcome === "created") {
          return {
            rows: [{
              outcome: "created",
              organization_id: orgId,
              name: params[0],
              slug: params[1],
              role: "owner",
              created_at: new Date("2026-03-01T00:00:00.000Z")
            }]
          };
        }
        return { rows: [{ outcome: createOutcome }] };
      }
      if (text.includes("worksphere_auth.update_organization_member_role")) {
        if (failDb) throw new Error("sensitive pg error");
        if (roleOutcome === "updated") {
          return {
            rows: [{
              outcome: "updated",
              organization_id: orgId,
              user_id: params[1],
              role: params[2],
              joined_at: new Date("2026-03-01T00:00:00.000Z")
            }]
          };
        }
        return { rows: [{ outcome: roleOutcome }] };
      }
      if (text.includes("worksphere_auth.remove_organization_member")) {
        if (failDb) throw new Error("sensitive pg error");
        return { rows: [{ outcome: removeOutcome, organization_id: orgId, user_id: params[1] }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  return {
    calls,
    pool: {
      async query(sql, params = []) {
        const text = String(sql).trim();
        calls.push({ sql: text, params });
        if (text.includes("authenticate_session")) {
          return {
            rows: authenticated
              ? [{ user_id: actorId, session_id: "session-id", email: "owner@example.test", full_name: "Owner", created_at: new Date("2026-01-02T03:04:05.000Z") }]
              : []
          };
        }
        return { rows: [] };
      },
      async connect() { return client; }
    }
  };
}

async function invokeRoute(router, method, routePath, request) {
  const layer = router.stack.find((entry) => entry.route?.path === routePath && entry.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${routePath} route is registered`);
  const handlers = layer.route.stack.map((entry) => entry.handle);
  const response = {
    statusCode: null,
    body: undefined,
    ended: false,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { this.ended = true; return this; }
  };
  let idx = 0;
  async function runNext() {
    const fn = handlers[idx++];
    if (!fn) return;
    let nextCalled = false;
    await fn(request, response, () => { nextCalled = true; });
    if (nextCalled) await runNext();
  }
  await runNext();
  return response;
}

test("POST /organizations creates an organization atomically via session context and rejects invalid/conflicting slugs", async () => {
  const fake = createMutationFakePool({ createOutcome: "created" });
  const router = createOrganizationRouter({ pool: fake.pool, nodeEnv: "test", corsOrigins: ["http://127.0.0.1:3100"] });
  const okRes = await invokeRoute(router, "post", "/", {
    headers: { cookie: `__Host-worksphere_session=${token}`, origin: "http://127.0.0.1:3100" },
    body: { name: "Acme Corp", slug: "acme-corp" }
  });
  assert.equal(okRes.statusCode, 201);
  assert.equal(okRes.body.organization.id, orgId);
  assert.equal(okRes.body.organization.role, "owner");

  const badRes = await invokeRoute(router, "post", "/", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    body: { name: "Acme", slug: "Bad Slug!" }
  });
  assert.equal(badRes.statusCode, 400);
  assert.equal(badRes.body.error.code, "INVALID_REQUEST");

  const conflictFake = createMutationFakePool({ createOutcome: "slug_conflict" });
  const conflictRouter = createOrganizationRouter({ pool: conflictFake.pool, nodeEnv: "test" });
  const conflictRes = await invokeRoute(conflictRouter, "post", "/", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    body: { name: "Acme", slug: "acme" }
  });
  assert.equal(conflictRes.statusCode, 409);
  assert.equal(conflictRes.body.error.code, "CONFLICT");

  const failFake = createMutationFakePool({ failDb: true });
  const failRouter = createOrganizationRouter({ pool: failFake.pool, nodeEnv: "test" });
  const failRes = await invokeRoute(failRouter, "post", "/", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    body: { name: "Acme", slug: "acme" }
  });
  assert.equal(failRes.statusCode, 503);
  assert.equal(failRes.body.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(JSON.stringify(failRes.body).includes("sensitive pg error"), false);
});

test("PATCH /organizations/:organizationId/members/:userId enforces validation, admin/owner hierarchy, and last-owner protection", async () => {
  const okFake = createMutationFakePool({ actorRole: "owner", roleOutcome: "updated" });
  const okRouter = createOrganizationMembersRouter({ pool: okFake.pool, nodeEnv: "test" });
  const okRes = await invokeRoute(okRouter, "patch", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: targetUserId },
    body: { role: "manager" }
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.member.role, "manager");

  const adminToOwnerFake = createMutationFakePool({ actorRole: "admin" });
  const adminRouter = createOrganizationMembersRouter({ pool: adminToOwnerFake.pool, nodeEnv: "test" });
  const forbiddenRes = await invokeRoute(adminRouter, "patch", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: targetUserId },
    body: { role: "owner" }
  });
  assert.equal(forbiddenRes.statusCode, 403);

  const lastOwnerFake = createMutationFakePool({ actorRole: "owner", roleOutcome: "last_owner_protected" });
  const lastOwnerRouter = createOrganizationMembersRouter({ pool: lastOwnerFake.pool, nodeEnv: "test" });
  const conflictRes = await invokeRoute(lastOwnerRouter, "patch", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: targetUserId },
    body: { role: "admin" }
  });
  assert.equal(conflictRes.statusCode, 409);

  const badUuidRes = await invokeRoute(okRouter, "patch", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: "not-a-uuid" },
    body: { role: "member" }
  });
  assert.equal(badUuidRes.statusCode, 400);
});

test("DELETE /organizations/:organizationId/members/:userId enforces RBAC, last-owner protection, and 204 removal", async () => {
  const okFake = createMutationFakePool({ actorRole: "owner", removeOutcome: "removed" });
  const okRouter = createOrganizationMembersRouter({ pool: okFake.pool, nodeEnv: "test" });
  const okRes = await invokeRoute(okRouter, "delete", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: targetUserId }
  });
  assert.equal(okRes.statusCode, 204);
  assert.equal(okRes.ended, true);

  const memberFake = createMutationFakePool({ actorRole: "member" });
  const memberRouter = createOrganizationMembersRouter({ pool: memberFake.pool, nodeEnv: "test" });
  const forbiddenRes = await invokeRoute(memberRouter, "delete", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: targetUserId }
  });
  assert.equal(forbiddenRes.statusCode, 403);

  const lastOwnerFake = createMutationFakePool({ actorRole: "owner", removeOutcome: "last_owner_protected" });
  const lastOwnerRouter = createOrganizationMembersRouter({ pool: lastOwnerFake.pool, nodeEnv: "test" });
  const conflictRes = await invokeRoute(lastOwnerRouter, "delete", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: actorId }
  });
  assert.equal(conflictRes.statusCode, 409);

  const notFoundFake = createMutationFakePool({ actorRole: "owner", removeOutcome: "not_found" });
  const notFoundRouter = createOrganizationMembersRouter({ pool: notFoundFake.pool, nodeEnv: "test" });
  const notFoundRes = await invokeRoute(notFoundRouter, "delete", "/:userId", {
    headers: { cookie: `__Host-worksphere_session=${token}` },
    params: { organizationId: orgId, userId: targetUserId }
  });
  assert.equal(notFoundRes.statusCode, 404);
});
