import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { TenantRealtimeBroker } from "../../backend/src/realtime/broker.js";
import { InMemoryIntegrationStore, InMemoryWebhookReplayStore } from "../../backend/src/integrations/adapters.js";
import { signWorkSphereWebhookPayload } from "../../backend/src/integrations/security.js";

const orgA = "4c59cc31-cdd8-46cf-9280-709885cda310";
const orgB = "7f113d7b-6e89-4cc4-a63e-6a8f10d8c0f2";
const actorA = "0ef1334e-3afc-446a-bdfb-547631d8d21a";
const sessionToken = "S".repeat(43);
const cookieHeader = `__Host-worksphere_session=${sessionToken}`;
const allowedOrigin = "http://127.0.0.1:3100";

function createTenantIsolatedFakePool() {
  return {
    async query(sql) {
      if (/worksphere_auth\.authenticate_session/i.test(sql)) {
        return {
          rows: [{
            session_id: "5d38e5f9-0332-4ea5-9e36-8d700fbbf500",
            user_id: actorA,
            email: "owner@org-a.example",
            full_name: "Org A Owner",
            created_at: "2026-12-03T10:00:00.000Z"
          }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      let currentOrg = null;
      return {
        async query(sql, params = []) {
          if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql.trim())) return { rows: [], rowCount: 0 };
          if (/set_config\('app\.current_session_token_hash'/i.test(sql)) return { rows: [{ set_config: params[0] }], rowCount: 1 };
          if (/worksphere_auth\.is_current_member/i.test(sql)) {
            currentOrg = params[0];
            return { rows: [{ is_member: currentOrg === orgA }], rowCount: 1 };
          }
          if (/set_config\('app\.current_organization_id'/i.test(sql)) return { rows: [{ set_config: params[0] }], rowCount: 1 };
          if (/FROM\s+public\.organization_memberships/i.test(sql)) {
            const targetOrg = params[0] ?? currentOrg;
            if (targetOrg !== orgA) return { rows: [], rowCount: 0 };
            return { rows: [{ role: "owner", actor_id: actorA }], rowCount: 1 };
          }
          if (/FROM\s+public\.projects/i.test(sql)) {
            if (currentOrg !== orgA) return { rows: [], rowCount: 0 };
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {}
      };
    }
  };
}

function sendHttp(baseUrl, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, baseUrl), { method, headers, agent: false, timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("Request timeout")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("Cross-service tenant isolation denies Org A actor from reading, mutating, overriding, or receiving Org B resources", async (t) => {
  const prevEnv = { NODE_ENV: process.env.NODE_ENV, CORS_ORIGIN: process.env.CORS_ORIGIN };
  process.env.NODE_ENV ??= "test";
  process.env.CORS_ORIGIN ??= allowedOrigin;
  const { createBusinessApp } = await import("../../backend/src/app.js");

  const broker = new TenantRealtimeBroker();
  const integrationStore = new InMemoryIntegrationStore();
  const webhookReplayStore = new InMemoryWebhookReplayStore({ nowFn: () => 1_764_800_000_000 });
  const orgASecret = "orgA-cross-tenant-test-secret-1234";
  const orgBIntegration = integrationStore.register({
    organizationId: orgB,
    provider: "webhook",
    name: "Org B Private Hook",
    targetUrl: "https://hooks.org-b.example/private",
    events: ["task.assigned"],
    signingSecret: "orgB-private-secret-never-exposed-9999",
    createdByUserId: actorA
  });
  integrationStore.register({
    organizationId: orgA,
    provider: "webhook",
    name: "Org A Hook",
    targetUrl: "https://hooks.org-a.example/events",
    events: ["task.assigned"],
    signingSecret: orgASecret,
    createdByUserId: actorA
  });

  const server = createServer(createBusinessApp({
    pool: createTenantIsolatedFakePool(),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    realtimeBroker: broker,
    integrationStore,
    webhookReplayStore,
    webhookNowSecondsFn: () => 1_764_800_000
  }));

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    broker.closeAll();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Direct cross-tenant access to Org B projects, integrations, SSE, and analytics returns 404 (non-disclosing)
  for (const orgBPath of [
    `/api/v1/organizations/${orgB}/projects`,
    `/api/v1/organizations/${orgB}/integrations`,
    `/api/v1/organizations/${orgB}/events/stream`,
    `/api/v1/organizations/${orgB}/analytics/overview`
  ]) {
    const res = await sendHttp(baseUrl, orgBPath, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 404, `Expected non-disclosing 404 for ${orgBPath}`);
    assert.doesNotMatch(res.text, /orgB-private-secret/);
  }

  // 2. Actor in Org A cannot delete Org B's integration even under Org A's URL path
  const crossDelete = await sendHttp(
    baseUrl,
    `/api/v1/organizations/${orgA}/integrations/${orgBIntegration.id}`,
    { method: "DELETE", headers: { Cookie: cookieHeader, Origin: allowedOrigin } }
  );
  assert.equal(crossDelete.status, 404);

  // 3. Header override to Org B while targeting Org A resources is rejected with 403 CROSS_TENANT_FORBIDDEN
  const headerOverride = await sendHttp(
    baseUrl,
    `/api/v1/organizations/${orgA}/integrations`,
    { headers: { Cookie: cookieHeader, "X-Organization-Id": orgB } }
  );
  assert.equal(headerOverride.status, 403);

  // 4. Signed webhook claiming Org A signature cannot inject Org B tenant ID into body
  const spoofedBody = JSON.stringify({ event: "task.assigned", organizationId: orgB });
  const sig = signWorkSphereWebhookPayload({
    secret: orgASecret,
    payload: spoofedBody,
    timestampSeconds: 1_764_800_000
  });
  const spoofRes = await sendHttp(
    baseUrl,
    `/api/v1/integrations/webhooks/worksphere/${orgA}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WorkSphere-Signature": sig.signatureHeader,
        "X-WorkSphere-Delivery": "cross-tenant-spoof-1"
      },
      body: spoofedBody
    }
  );
  assert.equal(spoofRes.status, 403);
});
