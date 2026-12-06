import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createAuthServiceApp } from "../../src/auth-service/app.js";

const orgId = "4c59cc31-cdd8-46cf-9280-709885cda310";
const projectId = "85c80683-b2dd-4bf6-9ce2-bd9e68ae90c3";
const milestoneId = "01fb5ae8-f340-40f2-90f5-3f5967487456";
const taskId = "84dbe291-eaec-42f2-8ca7-1a4e82559132";
const teamId = "22052c31-21b3-4de5-9f5c-2d12e7a4db21";
const invitationId = "33052c31-21b3-4de5-9f5c-2d12e7a4db21";
const actorId = "0ef1334e-3afc-446a-bdfb-547631d8d21a";
const memberUserId = "660ef449-47b7-46f4-bb0e-c8b110ae62e6";
const sessionToken = "S".repeat(43);
const validInviteToken = "T".repeat(43);
const cookieHeader = `__Host-worksphere_session=${sessionToken}`;
const allowedOrigin = "http://127.0.0.1:3100";

async function importBusinessAppModule() {
  const previous = {
    NODE_ENV: process.env.NODE_ENV,
    CORS_ORIGIN: process.env.CORS_ORIGIN
  };
  process.env.NODE_ENV ??= "test";
  process.env.CORS_ORIGIN ??= allowedOrigin;
  try {
    return await import("../../src/app.js");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function createFakePool({
  authenticated = true,
  member = true,
  platformAdmin = false,
  role = "owner",
  projectArchived = false,
  taskVersion = 3,
  taskAssignee = actorId,
  invitationOutcome = "accepted",
  throwOnMatch = null,
  throwError = new Error("secret-db-detail: relation missing")
} = {}) {
  const now = new Date("2026-12-03T10:00:00.000Z");
  const projectRow = {
    id: projectId, organization_id: orgId, name: "Roadmap", description: "Q1",
    status: projectArchived ? "archived" : "active", created_by: actorId,
    created_at: now, updated_at: now, archived_at: projectArchived ? now : null
  };
  const milestoneRow = {
    id: milestoneId, organization_id: orgId, project_id: projectId, name: "Beta",
    description: null, due_date: "2026-12-20", position: 0, status: "active",
    created_by: actorId, created_at: now, updated_at: now, archived_at: null
  };
  const taskRow = {
    id: taskId, organization_id: orgId, project_id: projectId, milestone_id: milestoneId,
    parent_task_id: null, title: "Ship API", description: null, status: "todo",
    priority: "high", assignee_user_id: taskAssignee, due_date: null, version: taskVersion,
    created_by: actorId, created_at: now, updated_at: now, archived_at: null
  };
  const invitationRow = {
    id: invitationId, organization_id: orgId, email: "invitee@example.test",
    invited_role: "member", invited_by_user_id: actorId, created_at: now,
    expires_at: new Date("2026-12-10T10:00:00.000Z"),
    accepted_at: null, accepted_by_user_id: null, revoked_at: null, revoked_by_user_id: null
  };
  const teamRow = {
    id: teamId, organization_id: orgId, name: "Core Team", description: "Delivery",
    created_by_user_id: actorId, created_at: now, updated_at: now
  };
  const teamMemberRow = {
    organization_id: orgId, team_id: teamId, user_id: memberUserId,
    team_role: "lead", added_by_user_id: actorId, joined_at: now
  };

  let queryCount = 0;

  async function runQuery(sql, params = []) {
    queryCount += 1;
    const normalized = String(sql).replace(/\s+/g, " ").trim();
    if (throwOnMatch && normalized.includes(throwOnMatch)) throw throwError;
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [], rowCount: 0 };
    if (normalized.includes("set_config(")) return { rows: [{ set_config: "ok" }], rowCount: 1 };
    if (normalized.includes("worksphere_auth.authenticate_session")) {
      return {
        rows: authenticated
          ? [{ session_id: "sess-1", user_id: actorId, email: "actor@example.test", full_name: "Actor", created_at: now }]
          : []
      };
    }
    if (normalized.includes("worksphere_auth.list_current_organizations")) {
      return {
        rows: [{
          organization_id: orgId, organization_name: "WorkSphere Org",
          organization_slug: "worksphere-org", membership_role: role, created_at: now
        }]
      };
    }
    if (normalized.includes("worksphere_auth.is_current_member")) {
      return { rows: [{ is_member: member }], rowCount: 1 };
    }
    if (normalized.includes("worksphere_auth.is_current_platform_admin")) {
      return { rows: [{ is_platform_admin: platformAdmin }], rowCount: 1 };
    }
    if (normalized.includes("membership.role::text AS role")) {
      return { rows: member ? [{ role, actor_id: actorId }] : [], rowCount: member ? 1 : 0 };
    }
    if (normalized.includes("worksphere_auth.list_manageable_organization_members")) {
      return { rows: [{ user_id: actorId, full_name: "Actor", membership_role: role, joined_at: now }] };
    }
    if (normalized.startsWith("INSERT INTO public.organization_invitations")) return { rows: [invitationRow], rowCount: 1 };
    if (normalized.includes("FROM public.organization_invitations") && normalized.includes("FOR UPDATE")) {
      return { rows: [{ id: invitationId, organization_id: orgId, invited_role: "member", accepted_at: null, revoked_at: null }], rowCount: 1 };
    }
    if (normalized.includes("FROM public.organization_invitations")) return { rows: [{ ...invitationRow, status: "pending" }], rowCount: 1 };
    if (normalized.startsWith("UPDATE public.organization_invitations")) {
      return { rows: [{ ...invitationRow, revoked_at: now, revoked_by_user_id: actorId }], rowCount: 1 };
    }
    if (normalized.includes("worksphere_auth.accept_organization_invitation")) {
      return { rows: [{ outcome: invitationOutcome, organization_id: orgId, invited_role: "member", joined_at: now }], rowCount: 1 };
    }
    if (normalized.includes("FROM public.teams WHERE organization_id = $1 AND id = $2")) {
      return { rows: [{ id: teamId }], rowCount: 1 };
    }
    if (normalized.includes("FROM public.teams")) return { rows: [teamRow], rowCount: 1 };
    if (normalized.startsWith("INSERT INTO public.teams")) return { rows: [teamRow], rowCount: 1 };
    if (normalized.startsWith("UPDATE public.teams")) return { rows: [{ ...teamRow, description: params[2] ?? teamRow.description }], rowCount: 1 };
    if (normalized.includes("FROM public.team_memberships")) return { rows: [teamMemberRow], rowCount: 1 };
    if (normalized.startsWith("INSERT INTO public.team_memberships")) return { rows: [teamMemberRow], rowCount: 1 };
    if (normalized.startsWith("UPDATE public.team_memberships")) return { rows: [{ ...teamMemberRow, team_role: params[3] }], rowCount: 1 };
    if (normalized.startsWith("DELETE FROM public.team_memberships")) return { rows: [{ user_id: memberUserId }], rowCount: 1 };

    if (normalized.startsWith("SELECT id, organization_id, name, description, status") && normalized.includes("FROM public.projects")) {
      if (normalized.includes("archived_at IS NULL") && projectArchived) return { rows: [], rowCount: 0 };
      return { rows: [projectRow], rowCount: 1 };
    }
    if (normalized.startsWith("SELECT id FROM public.projects")) {
      if (normalized.includes("archived_at IS NULL") && projectArchived) return { rows: [], rowCount: 0 };
      return { rows: [{ id: projectId }], rowCount: 1 };
    }
    if (normalized.startsWith("INSERT INTO public.projects")) return { rows: [projectRow], rowCount: 1 };
    if (normalized.startsWith("UPDATE public.projects")) return { rows: [{ ...projectRow, name: "Renamed" }], rowCount: 1 };
    if (normalized.includes("FROM public.project_milestones") && normalized.startsWith("SELECT")) return { rows: [milestoneRow], rowCount: 1 };
    if (normalized.startsWith("INSERT INTO public.project_milestones")) return { rows: [milestoneRow], rowCount: 1 };
    if (normalized.startsWith("UPDATE public.project_milestones")) return { rows: [{ ...milestoneRow, name: "Updated Milestone" }], rowCount: 1 };
    if (normalized.includes("FROM public.tasks") && normalized.startsWith("SELECT")) return { rows: [taskRow], rowCount: 1 };
    if (normalized.startsWith("INSERT INTO public.tasks")) return { rows: [taskRow], rowCount: 1 };
    if (normalized.startsWith("UPDATE public.tasks")) return { rows: [{ ...taskRow, version: taskRow.version + 1 }], rowCount: 1 };
    if (normalized.startsWith("SELECT 1 FROM public.organization_memberships")) return { rows: [{ "?column?": 1 }], rowCount: 1 };
    if (normalized.includes("FROM public.task_comments")) {
      return { rows: [{ id: taskId, task_id: taskId, author_user_id: actorId, body: "Looks good", created_at: now, cursor_created_at: now.toISOString() }], rowCount: 1 };
    }
    if (normalized.startsWith("INSERT INTO public.task_comments")) {
      return { rows: [{ id: taskId, task_id: taskId, author_user_id: actorId, body: params[4], created_at: now }], rowCount: 1 };
    }
    if (normalized.includes("FROM public.task_activity")) {
      return {
        rows: [{
          id: taskId, task_id: taskId, actor_user_id: actorId, event_type: "task.created",
          task_version: 1, event_data: { changedFields: ["created"] }, created_at: now,
          cursor_created_at: now.toISOString()
        }],
        rowCount: 1
      };
    }
    return { rows: [], rowCount: 0 };
  }

  return {
    get queryCount() { return queryCount; },
    resetQueryCount() { queryCount = 0; },
    query: runQuery,
    async connect() {
      return {
        query: runQuery,
        release() {}
      };
    }
  };
}

async function startTestServer(t, app) {
  const server = createServer(app);
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

function sendHttp(baseUrl, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(path, baseUrl);
    const requestHeaders = { ...headers };
    if (body !== undefined && requestHeaders["Content-Length"] === undefined) {
      requestHeaders["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = httpRequest({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: requestHeaders
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        if (text) {
          try { json = JSON.parse(text); } catch { json = null; }
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("business and health exports preserve production APIs and factory supports DB-free HTTP testing", async (t) => {
  const appModule = await importBusinessAppModule();
  const healthModule = await import("../../src/routes/health.js");
  assert.equal(typeof appModule.createBusinessApp, "function");
  assert.equal(typeof appModule.app, "function");
  assert.equal(typeof healthModule.createHealthRouter, "function");
  assert.equal(typeof healthModule.healthRouter, "function");

  let authProbe;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    authProbe = { url: String(url), options };
    return new Response(null, { status: 200 });
  });

  const readyApp = appModule.createBusinessApp({
    pool: createFakePool(),
    nodeEnv: "production",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "https://auth.example.invalid",
    trustedProxyAddresses: ["127.0.0.1"],
    checkDatabaseFn: async () => {}
  });
  const readyBaseUrl = await startTestServer(t, readyApp);
  const apiResponse = await sendHttp(readyBaseUrl, "/api/v1");
  assert.deepEqual(apiResponse.json, { name: "WorkSphere API", version: "v1" });
  assert.equal(apiResponse.headers["cache-control"], "private, no-store");
  const liveResponse = await sendHttp(readyBaseUrl, "/api/v1/health");
  assert.equal(liveResponse.status, 200);
  assert.equal(liveResponse.headers["cache-control"], "private, no-store");
  assert.deepEqual((await sendHttp(readyBaseUrl, "/api/v1/health/ready")).json, {
    status: "ready", dependencies: { postgres: "ok", authentication: "ok" }
  });
  assert.equal(authProbe.url, "https://auth.example.invalid/_internal/health/ready");
  assert.equal(authProbe.options.redirect, "error");
  assert.equal((await sendHttp(readyBaseUrl, "/api/v1/does-not-exist")).status, 404);

  const notReadyApp = appModule.createBusinessApp({
    pool: createFakePool(),
    nodeEnv: "production",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "https://auth.example.invalid",
    trustedProxyAddresses: ["127.0.0.1"],
    checkDatabaseFn: async () => { throw new Error("sensitive db error"); }
  });
  const notReadyBaseUrl = await startTestServer(t, notReadyApp);
  const notReady = await sendHttp(notReadyBaseUrl, "/api/v1/health/ready");
  assert.equal(notReady.status, 503);
  assert.equal(notReady.json.message, undefined);
  assert.equal(notReady.text.includes("sensitive"), false);
});

test("production readiness includes remote auth and returns unavailable when its probe fails", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  let requestedUrl;
  t.mock.method(globalThis, "fetch", async (url) => {
    requestedUrl = String(url);
    return new Response(null, { status: 503 });
  });
  const baseUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool(), nodeEnv: "production", corsOrigins: [allowedOrigin],
    authServiceOrigin: "https://auth.internal", authReadinessRequired: false,
    trustedProxyAddresses: ["127.0.0.1"], checkDatabaseFn: async () => {}
  }));

  const response = await sendHttp(baseUrl, "/api/v1/health/ready");
  assert.equal(response.status, 503);
  assert.deepEqual(response.json, {
    status: "not_ready", dependencies: { postgres: "ok", authentication: "unavailable" }
  });
  assert.equal(requestedUrl, "https://auth.internal/_internal/health/ready");
});

test("auth readiness aborts a stalled fetch at its overall deadline", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  let aborted = false;
  t.mock.method(globalThis, "fetch", (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      aborted = true;
      reject(signal.reason);
    }, { once: true });
  }));
  const baseUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool(), nodeEnv: "production", corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100", authReadinessRequired: true,
    trustedProxyAddresses: ["127.0.0.1"], checkDatabaseFn: async () => {}
  }));

  const response = await sendHttp(baseUrl, "/api/v1/health/ready");
  assert.equal(response.status, 503);
  assert.deepEqual(response.json, {
    status: "not_ready",
    dependencies: { postgres: "ok", authentication: "unavailable" }
  });
  assert.equal(aborted, true);
});

test("auth readiness deadline covers a stalled response body", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  let aborted = false;
  let bodyCleanupFinished = false;
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    }, { once: true });
    return new Response(new ReadableStream({
      cancel() {
        return new Promise((resolve) => signal.addEventListener("abort", () => {
          bodyCleanupFinished = true;
          resolve();
        }, { once: true }));
      }
    }));
  });
  const baseUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool(), nodeEnv: "production", corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100", authReadinessRequired: true,
    trustedProxyAddresses: ["127.0.0.1"], checkDatabaseFn: async () => {}
  }));

  const response = await sendHttp(baseUrl, "/api/v1/health/ready");
  assert.equal(response.status, 503);
  assert.equal(response.json.dependencies.authentication, "unavailable");
  assert.equal(aborted, true);
  assert.equal(bodyCleanupFinished, true);
});

test("auth readiness returns unavailable when body cleanup remains pending after abort", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  let aborted = false;
  let bodyCleanupStarted = false;
  const unhandledRejections = [];
  const onUnhandledRejection = (reason) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandledRejection);
  t.after(() => process.removeListener("unhandledRejection", onUnhandledRejection));
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    signal.addEventListener("abort", () => { aborted = true; }, { once: true });
    return new Response(new ReadableStream({
      cancel() {
        bodyCleanupStarted = true;
        return new Promise(() => {});
      }
    }));
  });
  const baseUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool(), nodeEnv: "production", corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100", authReadinessRequired: true,
    trustedProxyAddresses: ["127.0.0.1"], checkDatabaseFn: async () => {}
  }));

  const response = await sendHttp(baseUrl, "/api/v1/health/ready");
  assert.equal(response.status, 503);
  assert.equal(response.json.dependencies.authentication, "unavailable");
  assert.equal(aborted, true);
  assert.equal(bodyCleanupStarted, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandledRejections, []);
});

test("auth readiness cleans up a successful response body and clears its deadline timer", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  let bodyCleanupFinished = false;
  let requestSignal;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    requestSignal = options.signal;
    const body = new ReadableStream({
      cancel() {
        bodyCleanupFinished = true;
      }
    });
    return new Response(body, { status: 200 });
  });
  const baseUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool(), nodeEnv: "production", corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100", authReadinessRequired: true,
    trustedProxyAddresses: ["127.0.0.1"], checkDatabaseFn: async () => {}
  }));

  const response = await sendHttp(baseUrl, "/api/v1/health/ready");
  assert.equal(response.status, 200);
  assert.deepEqual(response.json, {
    status: "ready",
    dependencies: { postgres: "ok", authentication: "ok" }
  });
  assert.equal(bodyCleanupFinished, true);
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  assert.equal(requestSignal.aborted, false);
});

test("malformed JSON returns 400 and oversized JSON returns 413 on business and auth apps", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const businessUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool(),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));

  const badJson = await sendHttp(businessUrl, `/api/v1/organizations/${orgId}/projects`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: "{invalid-json"
  });
  assert.equal(badJson.status, 400);
  assert.deepEqual(badJson.json, { error: { code: "INVALID_REQUEST", message: "Request body must be valid JSON." } });

  const tooLargePayload = JSON.stringify({ name: "x".repeat(1024 * 1024 + 32) });
  const oversized = await sendHttp(businessUrl, `/api/v1/organizations/${orgId}/projects`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: tooLargePayload
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.json, { error: { code: "REQUEST_TOO_LARGE", message: "Request body is too large" } });

  const authApp = createAuthServiceApp({
    pool: createFakePool(),
    nodeEnv: "development",
    corsOrigins: [allowedOrigin],
    ticketKey: Buffer.alloc(32),
    ticketKeyId: "key-1",
    ticketAudience: "worksphere:dev:db",
    trustedGatewayAddresses: ["127.0.0.1", "::1"]
  });
  const authUrl = await startTestServer(t, authApp);
  const authBadJson = await sendHttp(authUrl, "/api/v1/auth/login", {
    method: "POST",
    headers: {
      Origin: allowedOrigin,
      "X-WorkSphere-Client-IP": "127.0.0.1",
      "Content-Type": "application/json"
    },
    body: "{bad"
  });
  assert.equal(authBadJson.status, 400);
  assert.equal(authBadJson.json.error.code, "INVALID_REQUEST");
  assert.equal(authBadJson.headers["cache-control"], "private, no-store");
});

test("A02 endpoints enforce authentication, non-disclosing tenant boundaries, and error sanitization over HTTP", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const unauthUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ authenticated: false }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  for (const [method, path] of [
    ["GET", "/api/v1/organizations"],
    ["GET", `/api/v1/organizations/${orgId}/members`],
    ["GET", `/api/v1/organizations/${orgId}/invitations`],
    ["POST", `/api/v1/invitations/accept`],
    ["GET", `/api/v1/organizations/${orgId}/teams`],
    ["GET", `/api/v1/organizations/${orgId}/projects`],
    ["GET", `/api/v1/organizations/${orgId}/tasks/${taskId}`]
  ]) {
    const res = await sendHttp(unauthUrl, path, {
      method,
      headers: method === "GET" ? {} : { Origin: allowedOrigin }
    });
    assert.equal(res.status, 401, `${method} ${path} requires authentication`);
    assert.equal(res.json.error.code, "UNAUTHENTICATED");
  }

  const nonMemberUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ member: false }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  for (const path of [
    `/api/v1/organizations/${orgId}/projects`,
    `/api/v1/organizations/${orgId}/teams`,
    `/api/v1/organizations/${orgId}/invitations`,
    `/api/v1/organizations/${orgId}/members`
  ]) {
    const res = await sendHttp(nonMemberUrl, path, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 404, `${path} hides cross-tenant existence`);
  }

  const invalidOrg = await sendHttp(nonMemberUrl, "/api/v1/organizations/not-a-uuid/projects", {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(invalidOrg.status, 400);
  assert.equal(invalidOrg.json.error.code, "INVALID_REQUEST");

  const failingUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ throwOnMatch: "accept_organization_invitation" }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  const failure = await sendHttp(failingUrl, "/api/v1/invitations/accept", {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ token: validInviteToken })
  });
  assert.equal(failure.status, 503);
  assert.equal(failure.json.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(failure.text.includes("secret-db-detail"), false);
});

test("invitations, teams, and members routes enforce HTTP methods, permissions, and consistent response shapes", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const ownerUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ role: "owner" }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));

  const orgs = await sendHttp(ownerUrl, "/api/v1/organizations", { headers: { Cookie: cookieHeader } });
  assert.equal(orgs.status, 200);
  assert.equal(orgs.json.organizations.length, 1);

  const members = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/members`, { headers: { Cookie: cookieHeader } });
  assert.equal(members.status, 200);
  assert.equal(members.json.members.length, 1);
  assert.equal(members.json.nextOffset, null);

  const createdInvite = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/invitations`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "invitee@example.test", role: "member" })
  });
  assert.equal(createdInvite.status, 201);
  assert.ok(createdInvite.json.invitation.id);
  assert.match(createdInvite.json.acceptanceToken, /^[A-Za-z0-9_-]{43}$/);

  const listedInvites = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/invitations?status=pending`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(listedInvites.status, 200);
  assert.equal(listedInvites.json.invitations.length, 1);

  const badInviteQuery = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/invitations?unexpected=1`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(badInviteQuery.status, 400);

  const revoked = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/invitations/${invitationId}/revoke`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader }
  });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.invitation.status, "revoked");

  const accepted = await sendHttp(ownerUrl, "/api/v1/invitations/accept", {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ token: validInviteToken })
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.membership.organizationId, orgId);

  const teamsList = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/teams`, { headers: { Cookie: cookieHeader } });
  assert.equal(teamsList.status, 200);
  assert.ok(Array.isArray(teamsList.json.teams), "GET /teams returns { teams, nextOffset }");
  assert.equal(teamsList.json.items, undefined);
  assert.equal(teamsList.json.nextOffset, null);

  const createdTeam = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/teams`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Core Team", description: "Delivery" })
  });
  assert.equal(createdTeam.status, 201);
  assert.equal(createdTeam.json.team.id, teamId);

  const patchedTeam = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/teams/${teamId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ description: "Updated" })
  });
  assert.equal(patchedTeam.status, 200);
  assert.equal(patchedTeam.json.team.description, "Updated");

  const addedTeamMember = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/teams/${teamId}/members`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ userId: memberUserId, role: "lead" })
  });
  assert.equal(addedTeamMember.status, 201);
  assert.equal(addedTeamMember.json.member.role, "lead");

  const listedTeamMembers = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/teams/${teamId}/members`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(listedTeamMembers.status, 200);
  assert.equal(listedTeamMembers.json.members.length, 1);

  const patchedTeamMember = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/teams/${teamId}/members/${memberUserId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ role: "member" })
  });
  assert.equal(patchedTeamMember.status, 200);
  assert.equal(patchedTeamMember.json.member.role, "member");

  const deletedTeamMember = await sendHttp(ownerUrl, `/api/v1/organizations/${orgId}/teams/${teamId}/members/${memberUserId}`, {
    method: "DELETE",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader }
  });
  assert.equal(deletedTeamMember.status, 204);
  assert.equal(deletedTeamMember.text, "");

  const memberUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ role: "member" }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  const deniedRoster = await sendHttp(memberUrl, `/api/v1/organizations/${orgId}/members`, { headers: { Cookie: cookieHeader } });
  assert.equal(deniedRoster.status, 403);
  const deniedTeamCreate = await sendHttp(memberUrl, `/api/v1/organizations/${orgId}/teams`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Denied" })
  });
  assert.equal(deniedTeamCreate.status, 403);
});

test("projects, milestones, tasks, comments, and activity routes validate queries, versions, and archived parents over HTTP", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const managerUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ role: "manager", taskVersion: 5 }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));

  for (const path of [
    `/api/v1/organizations/${orgId}/projects?unexpected=1`,
    `/api/v1/organizations/${orgId}/projects?limit=10&limit=20`,
    `/api/v1/organizations/${orgId}/projects/${projectId}/milestones?status=archived`,
    `/api/v1/organizations/${orgId}/projects/${projectId}/tasks?assignee=me`
  ]) {
    const res = await sendHttp(managerUrl, path, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 400, `${path} rejects unsupported query parameters`);
    assert.equal(res.json.error.code, "INVALID_REQUEST");
  }

  const createdProject = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Roadmap", description: "Q1" })
  });
  assert.equal(createdProject.status, 201);
  assert.equal(createdProject.json.project.id, projectId);

  const projects = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects?limit=10`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(projects.status, 200);
  assert.equal(projects.json.projects.length, 1);

  const projectDetail = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects/${projectId}`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(projectDetail.status, 200);

  const updatedProject = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects/${projectId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Renamed" })
  });
  assert.equal(updatedProject.status, 200);
  assert.equal(updatedProject.json.project.name, "Renamed");

  const createdMilestone = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects/${projectId}/milestones`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Beta" })
  });
  assert.equal(createdMilestone.status, 201);

  const milestones = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects/${projectId}/milestones`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(milestones.status, 200);
  assert.equal(milestones.json.milestones.length, 1);

  const updatedMilestone = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects/${projectId}/milestones/${milestoneId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Updated Milestone" })
  });
  assert.equal(updatedMilestone.status, 200);

  const createdTask = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects/${projectId}/tasks`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Ship API" })
  });
  assert.equal(createdTask.status, 201);

  const tasks = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/projects/${projectId}/tasks`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(tasks.status, 200);
  assert.equal(tasks.json.tasks.length, 1);

  const taskDetail = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/tasks/${taskId}`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(taskDetail.status, 200);

  const staleUpdate = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/tasks/${taskId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedVersion: 4, status: "done" })
  });
  assert.equal(staleUpdate.status, 409);
  assert.equal(staleUpdate.json.error.code, "TASK_VERSION_CONFLICT");
  assert.equal(staleUpdate.json.error.currentVersion, 5);

  const validUpdate = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/tasks/${taskId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedVersion: 5, status: "in_progress" })
  });
  assert.equal(validUpdate.status, 200);
  assert.equal(validUpdate.json.task.version, 6);

  const addedComment = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/tasks/${taskId}/comments`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ body: "Looks good" })
  });
  assert.equal(addedComment.status, 201);
  assert.equal(addedComment.json.comment.body, "Looks good");

  const comments = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/tasks/${taskId}/comments?limit=10`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(comments.status, 200);
  assert.equal(comments.json.comments.length, 1);

  const activity = await sendHttp(managerUrl, `/api/v1/organizations/${orgId}/tasks/${taskId}/activity?limit=10`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(activity.status, 200);
  assert.equal(activity.json.activity.length, 1);

  const archivedProjectUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ role: "manager", projectArchived: true }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  const blockedMilestoneUpdate = await sendHttp(
    archivedProjectUrl,
    `/api/v1/organizations/${orgId}/projects/${projectId}/milestones/${milestoneId}`,
    {
      method: "PATCH",
      headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Cannot edit under archived project" })
    }
  );
  assert.equal(blockedMilestoneUpdate.status, 400);
  assert.equal(blockedMilestoneUpdate.json.error.code, "INVALID_REQUEST");

  const memberUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ role: "member", taskAssignee: actorId }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  const forbiddenTaskField = await sendHttp(memberUrl, `/api/v1/organizations/${orgId}/tasks/${taskId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedVersion: 3, title: "Members cannot rename" })
  });
  assert.equal(forbiddenTaskField.status, 403);
  assert.equal(forbiddenTaskField.json.error.code, "FORBIDDEN");
});

test("A02 cookie-authenticated state-changing endpoints enforce origin protection while GET stays unaffected", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const pool = createFakePool({ role: "owner", taskVersion: 5 });
  const baseUrl = await startTestServer(t, createBusinessApp({
    pool,
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));

  const stateChangingCases = [
    ["POST", `/api/v1/organizations/${orgId}/projects`, { name: "Roadmap" }],
    ["PATCH", `/api/v1/organizations/${orgId}/projects/${projectId}`, { name: "Renamed" }],
    ["POST", `/api/v1/organizations/${orgId}/projects/${projectId}/milestones`, { name: "Beta" }],
    ["PATCH", `/api/v1/organizations/${orgId}/projects/${projectId}/milestones/${milestoneId}`, { name: "Updated Milestone" }],
    ["POST", `/api/v1/organizations/${orgId}/projects/${projectId}/tasks`, { title: "Ship API" }],
    ["PATCH", `/api/v1/organizations/${orgId}/tasks/${taskId}`, { expectedVersion: 5, status: "in_progress" }],
    ["POST", `/api/v1/organizations/${orgId}/tasks/${taskId}/comments`, { body: "Looks good" }],
    ["POST", `/api/v1/organizations/${orgId}/invitations`, { email: "invitee@example.test", role: "member" }],
    ["POST", `/api/v1/organizations/${orgId}/invitations/${invitationId}/revoke`, undefined],
    ["POST", "/api/v1/invitations/accept", { token: validInviteToken }],
    ["POST", `/api/v1/organizations/${orgId}/teams`, { name: "Core Team" }],
    ["PATCH", `/api/v1/organizations/${orgId}/teams/${teamId}`, { description: "Updated" }],
    ["POST", `/api/v1/organizations/${orgId}/teams/${teamId}/members`, { userId: memberUserId, role: "lead" }],
    ["PATCH", `/api/v1/organizations/${orgId}/teams/${teamId}/members/${memberUserId}`, { role: "member" }],
    ["DELETE", `/api/v1/organizations/${orgId}/teams/${teamId}/members/${memberUserId}`, undefined],
    ["PATCH", `/api/v1/organizations/${orgId}/members/${memberUserId}`, { role: "member" }],
    ["POST", "/api/v1/organizations", { name: "Org" }]
  ];

  for (const [method, path, body] of stateChangingCases) {
    pool.resetQueryCount();
    const missingOrigin = await sendHttp(baseUrl, path, {
      method,
      headers: body === undefined ? { Cookie: cookieHeader } : { Cookie: cookieHeader, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.equal(missingOrigin.status, 403, `${method} ${path} rejects missing Origin`);
    assert.equal(missingOrigin.json.error.code, "ORIGIN_REJECTED");
    assert.equal(pool.queryCount, 0, `${method} ${path} missing Origin hits zero DB queries`);

    const disallowedOrigin = await sendHttp(baseUrl, path, {
      method,
      headers: {
        Origin: "https://evil.example",
        Cookie: cookieHeader,
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.equal(disallowedOrigin.status, 403, `${method} ${path} rejects disallowed Origin`);
    assert.equal(disallowedOrigin.json.error.code, "ORIGIN_REJECTED");
    assert.equal(pool.queryCount, 0, `${method} ${path} disallowed Origin hits zero DB queries`);
  }

  for (const [method, path, body, expectedStatus] of [
    ["POST", `/api/v1/organizations/${orgId}/projects`, { name: "Roadmap" }, 201],
    ["PATCH", `/api/v1/organizations/${orgId}/tasks/${taskId}`, { expectedVersion: 5, status: "in_progress" }, 200],
    ["DELETE", `/api/v1/organizations/${orgId}/teams/${teamId}/members/${memberUserId}`, undefined, 204]
  ]) {
    const allowed = await sendHttp(baseUrl, path, {
      method,
      headers: {
        Origin: allowedOrigin,
        Cookie: cookieHeader,
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.equal(allowed.status, expectedStatus, `${method} ${path} succeeds with allowed Origin`);
  }

  for (const getPath of [
    "/api/v1/organizations",
    `/api/v1/organizations/${orgId}/members`,
    `/api/v1/organizations/${orgId}/invitations`,
    `/api/v1/organizations/${orgId}/teams`,
    `/api/v1/organizations/${orgId}/projects`,
    `/api/v1/organizations/${orgId}/tasks/${taskId}`
  ]) {
    const res = await sendHttp(baseUrl, getPath, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 200, `GET ${getPath} remains unaffected without Origin`);
  }
});

test("invitation acceptance and resource creation enforce rate limits with 429 TOO_MANY_REQUESTS while GET is unthrottled", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();

  // 1. Per-client IP rate limit on POST /api/v1/invitations/accept (10 per window; 11th rejected before DB)
  const ipPool = createFakePool({ role: "owner" });
  const ipLimitedUrl = await startTestServer(t, createBusinessApp({
    pool: ipPool,
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    trustedProxyAddresses: [],
    checkDatabaseFn: async () => {}
  }));
  for (let i = 0; i < 10; i++) {
    const res = await sendHttp(ipLimitedUrl, "/api/v1/invitations/accept", {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: cookieHeader,
        "Content-Type": "application/json",
        // Untrusted forwarding metadata must not create a fresh client bucket.
        "X-Forwarded-For": `198.51.100.${i + 1}`
      },
      body: JSON.stringify({ token: validInviteToken })
    });
    assert.equal(res.status, 200, `accept attempt ${i + 1} allowed`);
  }
  ipPool.resetQueryCount();
  const ipBlocked = await sendHttp(ipLimitedUrl, "/api/v1/invitations/accept", {
    method: "POST",
    headers: {
      Origin: allowedOrigin,
      Cookie: cookieHeader,
      "Content-Type": "application/json",
      "X-Forwarded-For": "203.0.113.250"
    },
    body: JSON.stringify({ token: validInviteToken })
  });
  assert.equal(ipBlocked.status, 429);
  assert.equal(ipBlocked.json.error.code, "TOO_MANY_REQUESTS");
  assert.ok(Number(ipBlocked.headers["retry-after"]) >= 1);
  assert.equal(ipPool.queryCount, 0, "pre-auth IP rate limit rejects before hitting database");

  // 2. Per-authenticated-user rate limit on POST /api/v1/invitations/accept across distinct client IPs
  const userPool = createFakePool({ role: "owner" });
  const userLimitedUrl = await startTestServer(t, createBusinessApp({
    pool: userPool,
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    trustedProxyAddresses: ["127.0.0.1"],
    checkDatabaseFn: async () => {}
  }));
  for (let i = 0; i < 10; i++) {
    const res = await sendHttp(userLimitedUrl, "/api/v1/invitations/accept", {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        Cookie: cookieHeader,
        "Content-Type": "application/json",
        "X-Forwarded-For": `198.51.100.${i + 1}`
      },
      body: JSON.stringify({ token: validInviteToken })
    });
    assert.equal(res.status, 200, `user accept attempt ${i + 1} allowed`);
  }
  const userBlocked = await sendHttp(userLimitedUrl, "/api/v1/invitations/accept", {
    method: "POST",
    headers: {
      Origin: allowedOrigin,
      Cookie: cookieHeader,
      "Content-Type": "application/json",
      "X-Forwarded-For": "198.51.100.99"
    },
    body: JSON.stringify({ token: validInviteToken })
  });
  assert.equal(userBlocked.status, 429);
  assert.equal(userBlocked.json.error.code, "TOO_MANY_REQUESTS");
  assert.ok(Number(userBlocked.headers["retry-after"]) >= 1);

  // 3. Resource-creation rate limit on POST /projects and POST /invitations, while GET remains unthrottled
  const createPool = createFakePool({ role: "owner" });
  const createLimitedUrl = await startTestServer(t, createBusinessApp({
    pool: createPool,
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  for (let i = 0; i < 30; i++) {
    const res = await sendHttp(createLimitedUrl, `/api/v1/organizations/${orgId}/projects`, {
      method: "POST",
      headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ name: `Roadmap ${i}` })
    });
    assert.equal(res.status, 201);
  }
  createPool.resetQueryCount();
  const projectBlocked = await sendHttp(createLimitedUrl, `/api/v1/organizations/${orgId}/projects`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Over cap" })
  });
  assert.equal(projectBlocked.status, 429);
  assert.equal(projectBlocked.json.error.code, "TOO_MANY_REQUESTS");
  assert.ok(Number(projectBlocked.headers["retry-after"]) >= 1);
  assert.equal(createPool.queryCount, 0);

  for (let i = 0; i < 30; i++) {
    const res = await sendHttp(createLimitedUrl, `/api/v1/organizations/${orgId}/invitations`, {
      method: "POST",
      headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ email: `invitee${i}@example.test`, role: "member" })
    });
    assert.equal(res.status, 201);
  }
  const inviteBlocked = await sendHttp(createLimitedUrl, `/api/v1/organizations/${orgId}/invitations`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "overcap@example.test", role: "member" })
  });
  assert.equal(inviteBlocked.status, 429);
  assert.equal(inviteBlocked.json.error.code, "TOO_MANY_REQUESTS");
  assert.ok(Number(inviteBlocked.headers["retry-after"]) >= 1);

  for (let i = 0; i < 35; i++) {
    const getRes = await sendHttp(createLimitedUrl, `/api/v1/organizations/${orgId}/projects`, {
      headers: { Cookie: cookieHeader }
    });
    assert.equal(getRes.status, 200, `GET remains unthrottled at request ${i + 1}`);
  }
});

test("A02 and A04 gap checks enforce UUID validation, cursor/pagination strictness, cookie uniqueness, and platform isolation", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();

  // 1. Invalid :organizationId UUID across invitations, teams, members, and analytics must return 400 (not 503) before DB queries
  const pool = createFakePool({ role: "owner" });
  const baseUrl = await startTestServer(t, createBusinessApp({
    pool,
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));

  for (const invalidOrgPath of [
    "/api/v1/organizations/not-a-uuid/invitations",
    "/api/v1/organizations/not-a-uuid/teams",
    "/api/v1/organizations/not-a-uuid/members",
    "/api/v1/organizations/not-a-uuid/analytics/overview"
  ]) {
    pool.resetQueryCount();
    const res = await sendHttp(baseUrl, invalidOrgPath, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 400, `${invalidOrgPath} returns 400 INVALID_REQUEST`);
    assert.equal(res.json.error.code, "INVALID_REQUEST");
  }

  // 2. Non-ISO timestamp cursors & loose query numeric coercion rejected 400 cleanly
  const nonIsoCursor = Buffer.from(JSON.stringify({ createdAt: "12/01/2026", id: taskId })).toString("base64url");
  for (const badQueryPath of [
    `/api/v1/organizations/${orgId}/tasks/${taskId}/comments?cursor=${nonIsoCursor}`,
    `/api/v1/organizations/${orgId}/tasks/${taskId}/activity?cursor=${nonIsoCursor}`,
    `/api/v1/organizations/${orgId}/invitations?offset=`,
    `/api/v1/organizations/${orgId}/teams?limit=1e2`,
    `/api/v1/organizations/${orgId}/members?limit[]=10`
  ]) {
    const res = await sendHttp(baseUrl, badQueryPath, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 400, `${badQueryPath} rejects invalid pagination/cursor with 400`);
    assert.equal(res.json.error.code, "INVALID_REQUEST");
  }

  // 3. Top-level array/primitive bodies rejected 400
  const arrayBody = await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/projects`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify(["not-an-object"])
  });
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.json.error.code, "INVALID_REQUEST");

  // 4. Duplicate session cookies fail closed with 401 UNAUTHENTICATED
  const duplicateCookie = await sendHttp(baseUrl, `/api/v1/organizations/${orgId}/projects`, {
    headers: { Cookie: `${cookieHeader}; ${cookieHeader}` }
  });
  assert.equal(duplicateCookie.status, 401);
  assert.equal(duplicateCookie.json.error.code, "UNAUTHENTICATED");

  // 5. Organization owner cannot access platform-admin endpoint (403); non-member platform admin gets 404 on org data
  const ownerPlatform = await sendHttp(baseUrl, "/api/v1/platform/me", { headers: { Cookie: cookieHeader } });
  assert.equal(ownerPlatform.status, 403);

  const nonMemberPlatformUrl = await startTestServer(t, createBusinessApp({
    pool: createFakePool({ member: false, platformAdmin: true }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  const platformStatus = await sendHttp(nonMemberPlatformUrl, "/api/v1/platform/me", { headers: { Cookie: cookieHeader } });
  assert.equal(platformStatus.status, 200);
  assert.equal(platformStatus.json.platformAdmin, true);

  const crossTenantProjects = await sendHttp(nonMemberPlatformUrl, `/api/v1/organizations/${orgId}/projects`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(crossTenantProjects.status, 404);
});
