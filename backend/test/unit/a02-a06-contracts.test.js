import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";

process.env.NODE_ENV ??= "test";
process.env.CORS_ORIGIN ??= "http://127.0.0.1:3100";

const { createBusinessApp } = await import("../../src/app.js");
const { TenantRealtimeBroker } = await import("../../src/realtime/broker.js");

const token = "C".repeat(43);
const tokenHash = createHash("sha256").update(token, "utf8").digest();
const actorId = "11111111-1111-4111-8111-111111111111";
const targetUserId = "22222222-2222-4222-8222-222222222222";
const orgId = "33333333-3333-4333-8333-333333333333";
const allowedOrigin = "http://127.0.0.1:3100";

function createContractPool({
  authenticated = true,
  isMember = true,
  actorRole = "owner",
  createOutcome = "created",
  roleOutcome = "updated",
  removeOutcome = "removed"
} = {}) {
  const client = {
    async query(sql, params = []) {
      const text = String(sql);
      if (text.includes("is_current_member")) return { rows: [{ is_member: isMember }] };
      if (text.includes("FROM public.organization_memberships")) {
        return { rows: [{ role: actorRole, actor_id: actorId }] };
      }
      if (text.includes("worksphere_auth.create_organization")) {
        if (createOutcome === "created") {
          return {
            rows: [{
              outcome: "created",
              organization_id: orgId,
              name: params[0],
              slug: params[1],
              role: "owner",
              created_at: new Date("2026-12-01T00:00:00.000Z")
            }]
          };
        }
        return { rows: [{ outcome: createOutcome }] };
      }
      if (text.includes("worksphere_auth.update_organization_member_role")) {
        return {
          rows: [{
            outcome: roleOutcome,
            organization_id: orgId,
            user_id: params[1],
            role: params[2],
            joined_at: new Date("2026-12-01T00:00:00.000Z")
          }]
        };
      }
      if (text.includes("worksphere_auth.remove_organization_member")) {
        return { rows: [{ outcome: removeOutcome, organization_id: orgId, user_id: params[1] }] };
      }
      return { rows: [] };
    },
    release() {}
  };

  return {
    async query(sql, params = []) {
      if (String(sql).includes("authenticate_session")) {
        assert.deepEqual(params, [tokenHash]);
        return {
          rows: authenticated
            ? [{ user_id: actorId, session_id: "sess-1", email: "user@example.test", full_name: "User", created_at: new Date("2026-12-01T00:00:00.000Z") }]
            : []
        };
      }
      return { rows: [] };
    },
    async connect() { return client; }
  };
}

async function withTestServer(t, appOptions) {
  const app = createBusinessApp({
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "https://auth.example.invalid",
    trustedProxyAddresses: ["127.0.0.1"],
    checkDatabaseFn: async () => {},
    ...appOptions
  });
  const server = createServer(app);
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (err) => err ? reject(err) : resolve()));
  t.after(() => new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((err) => err ? reject(err) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function sendJson(baseUrl, path, { method = "GET", cookie = `__Host-worksphere_session=${token}`, origin = allowedOrigin, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(path, baseUrl);
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (origin) headers.Origin = origin;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = httpRequest({
      hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`, method, headers
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        if (text) { try { json = JSON.parse(text); } catch { json = null; } }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("HTTP contract: organization creation and member management enforce auth, origin, RBAC, and conflict codes", async (t) => {
  const baseUrl = await withTestServer(t, { pool: createContractPool() });

  const unauth = await sendJson(baseUrl, "/api/v1/organizations", {
    method: "POST", cookie: null, body: JSON.stringify({ name: "Org", slug: "org" })
  });
  assert.equal(unauth.status, 401);

  const noOrigin = await sendJson(baseUrl, "/api/v1/organizations", {
    method: "POST", origin: null, body: JSON.stringify({ name: "Org", slug: "org" })
  });
  assert.equal(noOrigin.status, 403);

  const created = await sendJson(baseUrl, "/api/v1/organizations", {
    method: "POST", body: JSON.stringify({ name: "Org", slug: "org" })
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.organization.role, "owner");

  const updated = await sendJson(baseUrl, `/api/v1/organizations/${orgId}/members/${targetUserId}`, {
    method: "PATCH", body: JSON.stringify({ role: "manager" })
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.member.role, "manager");

  const removed = await sendJson(baseUrl, `/api/v1/organizations/${orgId}/members/${targetUserId}`, {
    method: "DELETE"
  });
  assert.equal(removed.status, 204);

  const conflictUrl = await withTestServer(t, {
    pool: createContractPool({ roleOutcome: "last_owner_protected" })
  });
  const conflict = await sendJson(conflictUrl, `/api/v1/organizations/${orgId}/members/${targetUserId}`, {
    method: "PATCH", body: JSON.stringify({ role: "admin" })
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "CONFLICT");
});

test("HTTP contract: analytics proxy enforces RBAC and forwards verified overview responses", async (t) => {
  const memberUrl = await withTestServer(t, {
    pool: createContractPool({ actorRole: "member" }),
    analyticsClient: {
      async fetchReport({ role }) {
        if (!["owner", "admin", "manager"].includes(role)) {
          const err = new Error("Forbidden");
          err.status = 403;
          err.code = "ANALYTICS_FORBIDDEN";
          throw err;
        }
        throw new Error("unexpected");
      }
    }
  });
  const denied = await sendJson(memberUrl, `/api/v1/organizations/${orgId}/analytics/overview`);
  assert.equal(denied.status, 503);

  const adminUrl = await withTestServer(t, {
    pool: createContractPool({ actorRole: "admin" }),
    analyticsClient: {
      async fetchReport({ organizationId, reportType }) {
        assert.equal(reportType, "overview");
        return {
          organization_id: organizationId,
          as_of_date: "2026-12-05",
          window_start: null,
          window_end: null,
          total_projects: 1,
          active_projects: 1,
          total_tasks: 2,
          completion_rate_pct: 50,
          total_estimated_hours: 4,
          total_logged_hours: 2,
          metric_availability: {},
          status_distribution: [],
          priority_distribution: [],
          overdue_metrics: { overdue_count: 0, due_within_7_days_count: 0, unassigned_open_count: 0 }
        };
      }
    }
  });
  const ok = await sendJson(adminUrl, `/api/v1/organizations/${orgId}/analytics/overview`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.organization_id, orgId);
  assert.equal(ok.json.completion_rate_pct, 50);
});

test("HTTP contract: SSE events endpoint enforces tenant membership and streams scoped events cleanly", async (t) => {
  const nonMemberUrl = await withTestServer(t, {
    pool: createContractPool({ isMember: false }),
    realtimeBroker: new TenantRealtimeBroker({ heartbeatIntervalMs: 60_000 })
  });
  const denied = await sendJson(nonMemberUrl, `/api/v1/organizations/${orgId}/events/stream`);
  assert.equal(denied.status, 404);

  const broker = new TenantRealtimeBroker({ heartbeatIntervalMs: 60_000 });
  const baseUrl = await withTestServer(t, {
    pool: createContractPool({ isMember: true }),
    realtimeBroker: broker
  });

  await new Promise((resolve, reject) => {
    const parsed = new URL(`/api/v1/organizations/${orgId}/events/stream`, baseUrl);
    let settled = false;
    const req = httpRequest({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: "GET",
      headers: { Cookie: `__Host-worksphere_session=${token}` }
    }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers["content-type"]), /^text\/event-stream/);
      let buffer = "";
      let published = false;
      res.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        if (!published) {
          published = true;
          broker.publish({
            organizationId: orgId,
            taskId: "44444444-4444-4444-8444-444444444444",
            eventType: "task.status_changed",
            idempotencyKey: "evt-1"
          });
        }
        if (!settled && buffer.includes("task.status_changed")) {
          settled = true;
          req.destroy();
          resolve();
        }
      });
    });
    req.on("error", (err) => {
      if (!settled) reject(err);
    });
    req.end();
  });
});
