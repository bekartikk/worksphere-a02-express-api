import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { TenantRealtimeBroker, RealtimeEventValidationError, validateRealtimeEventInput } from "../../src/realtime/broker.js";

const orgA = "11111111-1111-4111-8111-111111111111";
const orgB = "22222222-2222-4222-8222-222222222222";
const projectId = "33333333-3333-4333-8333-333333333333";
const taskId = "44444444-4444-4444-8444-444444444444";
const actorId = "55555555-5555-4555-8555-555555555555";
const assigneeId = "66666666-6666-4666-8666-666666666666";
const allowedOrigin = "http://127.0.0.1:3100";
const sessionToken = "R".repeat(43);
const cookieHeader = `__Host-worksphere_session=${sessionToken}`;

async function importBusinessAppModule() {
  const previous = { NODE_ENV: process.env.NODE_ENV, CORS_ORIGIN: process.env.CORS_ORIGIN };
  process.env.NODE_ENV ??= "test";
  process.env.CORS_ORIGIN ??= allowedOrigin;
  try {
    return await import("../../src/app.js");
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function createFakePool({ authenticated = true, memberOrgs = new Set([orgA]), role = "manager", taskVersion = 3, taskAssignee = null } = {}) {
  const now = new Date("2026-12-04T09:00:00.000Z");
  let activeOrg = null;
  async function runQuery(sql, params = []) {
    const normalized = String(sql).replace(/\s+/g, " ").trim();
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) {
      if (normalized === "ROLLBACK" || normalized === "COMMIT") activeOrg = null;
      return { rows: [], rowCount: 0 };
    }
    if (normalized.includes("set_config('app.current_organization_id'")) {
      activeOrg = params[0];
      return { rows: [{ set_config: "ok" }], rowCount: 1 };
    }
    if (normalized.includes("set_config(")) return { rows: [{ set_config: "ok" }], rowCount: 1 };
    if (normalized.includes("worksphere_auth.authenticate_session")) {
      return {
        rows: authenticated
          ? [{ session_id: "sess-sse-1", user_id: actorId, email: "sse@example.test", full_name: "SSE Actor", created_at: now }]
          : []
      };
    }
    if (normalized.includes("worksphere_auth.is_current_member")) {
      return { rows: [{ is_member: memberOrgs.has(params[0]) }], rowCount: 1 };
    }
    if (normalized.includes("membership.role::text AS role")) {
      const targetOrg = params[0];
      return { rows: memberOrgs.has(targetOrg) ? [{ role, actor_id: actorId }] : [], rowCount: memberOrgs.has(targetOrg) ? 1 : 0 };
    }
    if (normalized.startsWith("SELECT id FROM public.projects")) return { rows: [{ id: projectId }], rowCount: 1 };
    if (normalized.startsWith("SELECT 1 FROM public.organization_memberships")) return { rows: [{ "?column?": 1 }], rowCount: 1 };
    if (normalized.includes("FROM public.tasks") && normalized.startsWith("SELECT")) {
      return {
        rows: [{
          id: taskId, organization_id: activeOrg ?? orgA, project_id: projectId, milestone_id: null, parent_task_id: null,
          title: "Realtime task", description: null, status: "todo", priority: "high",
          assignee_user_id: taskAssignee, due_date: null, version: taskVersion, created_by: actorId,
          created_at: now, updated_at: now, archived_at: null
        }],
        rowCount: 1
      };
    }
    if (normalized.startsWith("UPDATE public.tasks")) {
      return {
        rows: [{
          id: taskId, organization_id: orgA, project_id: projectId, milestone_id: null, parent_task_id: null,
          title: "Realtime task", description: null, status: "in_progress", priority: "high",
          assignee_user_id: assigneeId, due_date: null, version: taskVersion + 1, created_by: actorId,
          created_at: now, updated_at: now, archived_at: null
        }],
        rowCount: 1
      };
    }
    if (normalized.startsWith("INSERT INTO public.task_comments")) {
      return {
        rows: [{ id: "77777777-7777-4777-8777-777777777777", task_id: taskId, author_user_id: actorId, body: params[4], created_at: now }],
        rowCount: 1
      };
    }
    return { rows: [], rowCount: 0 };
  }
  return {
    query: runQuery,
    connect: async () => ({ query: runQuery, release() {} })
  };
}

async function startServer(t, app) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  t.after(() => new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, 1000);
    timer.unref?.();
    server.closeAllConnections?.();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  }));
  return `http://127.0.0.1:${address.port}`;
}

function httpJson(baseUrl, path, { method = "GET", headers = {}, body, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      agent: false,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`HTTP JSON timeout for ${path}`)));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function openSse(baseUrl, path, headers = {}, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    let buffer = "";
    let ended = false;
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers,
      agent: false
    }, (res) => {
      clearTimeout(connectTimer);
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
      });
      res.on("end", () => { ended = true; });
      res.on("close", () => { ended = true; });
      resolve({
        status: res.statusCode,
        headers: res.headers,
        getBuffer: () => buffer,
        isEnded: () => ended,
        close: () => {
          res.destroy();
          req.destroy();
        }
      });
    });
    const connectTimer = setTimeout(() => {
      req.destroy(new Error(`SSE connect timeout for ${path}`));
    }, timeoutMs);
    connectTimer.unref?.();
    req.on("error", (err) => {
      clearTimeout(connectTimer);
      reject(err);
    });
    req.end();
  });
}

async function waitForMatch(predicate, { timeoutMs = 2000, description = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
}

test("TenantRealtimeBroker validates events, isolates tenants, deduplicates retries, and scopes Last-Event-ID replay", () => {
  const broker = new TenantRealtimeBroker();

  assert.throws(() => validateRealtimeEventInput({
    organizationId: orgA,
    taskId,
    eventType: "task.assigned",
    idempotencyKey: "k1",
    summary: { sessionTokenHash: "must-reject" }
  }), RealtimeEventValidationError);

  const first = broker.publish({
    organizationId: orgA,
    taskId,
    projectId,
    eventType: "task.assigned",
    taskVersion: 1,
    idempotencyKey: "dup-key-1"
  });
  const dup = broker.publish({
    organizationId: orgA,
    taskId,
    projectId,
    eventType: "task.assigned",
    taskVersion: 1,
    idempotencyKey: "dup-key-1"
  });
  const second = broker.publish({
    organizationId: orgA,
    taskId,
    projectId,
    eventType: "task.status_changed",
    taskVersion: 2,
    idempotencyKey: "key-2"
  });
  broker.publish({
    organizationId: orgB,
    taskId,
    projectId,
    eventType: "task.assigned",
    taskVersion: 1,
    idempotencyKey: "dup-key-1"
  });

  assert.equal(first.published, true);
  assert.equal(dup.published, false);
  assert.equal(dup.duplicate, true);
  assert.equal(second.published, true);

  const replayed = broker.replaySince(orgA, first.event.id);
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].id, second.event.id);
  // Cross-tenant Last-Event-ID cursor MUST replay nothing
  assert.equal(broker.replaySince(orgA, `${orgB}:0`).length, 0);
  assert.equal(broker.replaySince(orgA, "malformed").length, 0);
});

test("SSE endpoint enforces authentication, tenant membership, overrides, cross-tenant isolation, and reconnect replay", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const broker = new TenantRealtimeBroker();
  t.after(() => broker.closeAll());

  // 1. Unauthenticated -> 401
  const unauthUrl = await startServer(t, createBusinessApp({
    pool: createFakePool({ authenticated: false }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    realtimeBroker: broker
  }));
  const unauthRes = await httpJson(unauthUrl, `/api/v1/organizations/${orgA}/events/stream`);
  assert.equal(unauthRes.status, 401);

  // 2. Authenticated member of orgA only
  const url = await startServer(t, createBusinessApp({
    pool: createFakePool({ authenticated: true, memberOrgs: new Set([orgA]) }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    realtimeBroker: broker
  }));

  // Invalid org UUID -> 400
  const invalidOrg = await httpJson(url, "/api/v1/organizations/bad-uuid/events/stream", { headers: { Cookie: cookieHeader } });
  assert.equal(invalidOrg.status, 400);

  // Cross-tenant non-member orgB -> 404
  const nonMember = await httpJson(url, `/api/v1/organizations/${orgB}/events/stream`, { headers: { Cookie: cookieHeader } });
  assert.equal(nonMember.status, 404);

  // Client override X-Organization-Id or query -> 403 CROSS_TENANT_FORBIDDEN
  const headerOverride = await httpJson(url, `/api/v1/organizations/${orgA}/events/stream`, {
    headers: { Cookie: cookieHeader, "X-Organization-Id": orgB }
  });
  assert.equal(headerOverride.status, 403);
  assert.equal(headerOverride.json.error.code, "CROSS_TENANT_FORBIDDEN");

  // 3. Live SSE stream for orgA receives only orgA events (never orgB) without exposing cookies/tokens
  let stream;
  let reconnect;
  let orgAFirst;
  try {
    stream = await openSse(url, `/api/v1/organizations/${orgA}/events/stream`, { Cookie: cookieHeader });
    assert.equal(stream.status, 200);
    assert.match(stream.headers["content-type"], /text\/event-stream/);
    await waitForMatch(() => stream.getBuffer().includes(": connected\n\n"), { description: "SSE initial connect frame" });

    broker.publish({
      organizationId: orgB,
      taskId,
      projectId,
      eventType: "task.assigned",
      taskVersion: 1,
      idempotencyKey: "secret-org-b-event"
    });
    orgAFirst = broker.publish({
      organizationId: orgA,
      taskId,
      projectId,
      eventType: "task.assigned",
      taskVersion: 1,
      idempotencyKey: "org-a-sse-1"
    });
    await waitForMatch(() => stream.getBuffer().includes(`id: ${orgAFirst.event.id}`), { description: "orgA SSE event frame" });

    const received = stream.getBuffer();
    assert.ok(received.includes(`id: ${orgAFirst.event.id}`));
    assert.ok(received.includes("event: task.assigned"));
    assert.ok(!received.includes(orgB));
    assert.ok(!received.includes(sessionToken));
    stream.close();
    stream = null;

    // 4. Reconnect with Last-Event-ID replays missed orgA events after cursor
    const orgASecond = broker.publish({
      organizationId: orgA,
      taskId,
      projectId,
      eventType: "task.status_changed",
      taskVersion: 2,
      idempotencyKey: "org-a-sse-2"
    });
    reconnect = await openSse(url, `/api/v1/organizations/${orgA}/events/stream`, {
      Cookie: cookieHeader,
      "Last-Event-ID": orgAFirst.event.id
    });
    await waitForMatch(() => reconnect.getBuffer().includes(`id: ${orgASecond.event.id}`), { description: "reconnect SSE replay frame" });
    const replayedText = reconnect.getBuffer();
    assert.ok(replayedText.includes(`id: ${orgASecond.event.id}`));
    assert.ok(!replayedText.includes(`id: ${orgAFirst.event.id}`));

    // 5. broker.closeAll() closes active SSE response cleanly
    assert.equal(broker.subscriberCount(orgA), 1);
    broker.closeAll();
    assert.equal(broker.subscriberCount(orgA), 0);
    await waitForMatch(() => reconnect.isEnded(), { description: "broker.closeAll response end" });
  } finally {
    stream?.close();
    reconnect?.close();
  }
});

test("Concurrent 409 task version conflicts emit zero SSE events while committed task updates and comments emit deterministic events", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const broker = new TenantRealtimeBroker();
  t.after(() => broker.closeAll());

  const url = await startServer(t, createBusinessApp({
    pool: createFakePool({ authenticated: true, memberOrgs: new Set([orgA]), role: "manager", taskVersion: 5, taskAssignee: null }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    realtimeBroker: broker
  }));

  const receivedEvents = [];
  const unsub = broker.subscribe(orgA, (evt) => receivedEvents.push(evt));
  t.after(unsub);

  // Stale expectedVersion=3 when DB version is 5 -> 409 TASK_VERSION_CONFLICT & 0 emitted SSE events
  const conflict = await httpJson(url, `/api/v1/organizations/${orgA}/tasks/${taskId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedVersion: 3, status: "in_progress" })
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "TASK_VERSION_CONFLICT");
  assert.equal(receivedEvents.length, 0);

  // Matching expectedVersion=5 commits -> emits task.assigned, task.status_changed, workflow.activity
  const okUpdate = await httpJson(url, `/api/v1/organizations/${orgA}/tasks/${taskId}`, {
    method: "PATCH",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ expectedVersion: 5, status: "in_progress", assigneeUserId: assigneeId })
  });
  assert.equal(okUpdate.status, 200);
  assert.deepEqual(receivedEvents.map((e) => e.eventType), [
    "task.assigned",
    "task.status_changed",
    "workflow.activity"
  ]);

  // Comment creation emits task.comment_added
  const commentRes = await httpJson(url, `/api/v1/organizations/${orgA}/tasks/${taskId}/comments`, {
    method: "POST",
    headers: { Origin: allowedOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ body: "Queued delivery confirmed" })
  });
  assert.equal(commentRes.status, 201);
  assert.equal(receivedEvents.at(-1).eventType, "task.comment_added");
});
