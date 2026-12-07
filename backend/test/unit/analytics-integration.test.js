import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { createAnalyticsServiceClient } from "../../src/analytics/client.js";
import { ANALYTICS_AUDIENCE, ANALYTICS_ISSUER } from "../../src/analytics/signing.js";

const orgA = "11111111-1111-4111-8111-111111111111";
const orgB = "22222222-2222-4222-8222-222222222222";
const actorId = "0ef1334e-3afc-446a-bdfb-547631d8d21a";
const sessionToken = "S".repeat(43);
const expectedSessionTokenHash = createHash("sha256").update(sessionToken, "utf8").digest("hex");
const cookieHeader = `__Host-worksphere_session=${sessionToken}`;
const allowedOrigin = "http://127.0.0.1:3100";
const testKeyBytes = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const testKeyBase64Url = testKeyBytes.toString("base64url");
const testKeyId = "analytics-test-key-1";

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

function createFakePool({ authenticated = true, member = true, role = "manager" } = {}) {
  const now = new Date("2026-12-03T10:00:00.000Z");
  async function runQuery(sql) {
    const normalized = String(sql).replace(/\s+/g, " ").trim();
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [], rowCount: 0 };
    if (normalized.includes("set_config(")) return { rows: [{ set_config: "ok" }], rowCount: 1 };
    if (normalized.includes("worksphere_auth.authenticate_session")) {
      return {
        rows: authenticated
          ? [{ session_id: "sess-1", user_id: actorId, email: "actor@example.test", full_name: "Actor", created_at: now }]
          : []
      };
    }
    if (normalized.includes("worksphere_auth.is_current_member")) {
      return { rows: [{ is_member: member }], rowCount: 1 };
    }
    if (normalized.includes("membership.role::text AS role")) {
      return { rows: member ? [{ role, actor_id: actorId }] : [], rowCount: member ? 1 : 0 };
    }
    throw new Error(`Unexpected SQL in fake pool: ${normalized}`);
  }
  return {
    query: runQuery,
    connect: async () => ({ query: runQuery, release: () => {} })
  };
}

async function withServer(app, run) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function requestJson(baseUrl, path, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("Express forwards authorized organization analytics with valid HMAC-SHA256 service context", async () => {
  const { createBusinessApp } = await importBusinessAppModule();
  const captured = [];
  const analyticsClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: testKeyBase64Url,
    now: () => 1764800000,
    fetchImpl: async (url, init) => {
      captured.push({ url, init });
      return new Response(JSON.stringify({ organization_id: orgA, total_tasks: 2 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  });

  const app = createBusinessApp({ pool: createFakePool({ role: "manager" }), nodeEnv: "test", analyticsClient });
  await withServer(app, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview?start_date=2026-12-01&end_date=2026-12-02`, {
      headers: {
        Cookie: cookieHeader,
        "X-WorkSphere-Service-Context": "forged-client-header-must-be-ignored"
      }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.organization_id, orgA);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].init.redirect, "error");

    const authHeader = captured[0].init.headers.Authorization;
    assert.ok(authHeader.startsWith("Bearer "));
    const [payloadSeg, macSeg] = authHeader.slice(7).split(".");
    const expectedMac = createHmac("sha256", testKeyBytes).update(payloadSeg, "ascii").digest("base64url");
    assert.equal(macSeg, expectedMac);

    const claims = JSON.parse(Buffer.from(payloadSeg, "base64url").toString("utf8"));
    assert.equal(claims.iss, ANALYTICS_ISSUER);
    assert.equal(claims.aud, ANALYTICS_AUDIENCE);
    assert.equal(claims.key_id, testKeyId);
    assert.equal(claims.actor_user_id, actorId);
    assert.equal(claims.organization_id, orgA);
    assert.equal(claims.role, "manager");
    assert.equal(claims.session_token_hash, expectedSessionTokenHash);
    assert.equal(claims.iat, 1764800000);
    assert.equal(claims.exp, 1764800060);
    assert.match(claims.nonce, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(res.body).includes(expectedSessionTokenHash));
  });
});

test("Express denies unauthenticated requests, non-members, member/auditor roles, and tenant or session overrides", async () => {
  const { createBusinessApp } = await importBusinessAppModule();
  let fetchCalled = 0;
  const analyticsClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: testKeyBase64Url,
    fetchImpl: async () => {
      fetchCalled += 1;
      return new Response("{}", { status: 200 });
    }
  });

  // Unauthenticated
  const unauthApp = createBusinessApp({ pool: createFakePool({ authenticated: false }), nodeEnv: "test", analyticsClient });
  await withServer(unauthApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`);
    assert.equal(res.status, 401);
  });

  // Authenticated non-member
  const nonMemberApp = createBusinessApp({ pool: createFakePool({ member: false }), nodeEnv: "test", analyticsClient });
  await withServer(nonMemberApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 404);
  });

  // Team member role denied (least-privilege)
  const memberApp = createBusinessApp({ pool: createFakePool({ role: "member" }), nodeEnv: "test", analyticsClient });
  await withServer(memberApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/workloads`, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "ANALYTICS_FORBIDDEN");
  });

  // Tenant mismatch or client-supplied session_token_hash rejected before calling FastAPI
  const ownerApp = createBusinessApp({ pool: createFakePool({ role: "owner" }), nodeEnv: "test", analyticsClient });
  await withServer(ownerApp, async (baseUrl) => {
    const qMismatch = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/projects?organization_id=${orgB}`, {
      headers: { Cookie: cookieHeader }
    });
    assert.equal(qMismatch.status, 403);
    assert.equal(qMismatch.body.error.code, "CROSS_TENANT_FORBIDDEN");

    const hMismatch = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/throughput`, {
      headers: { Cookie: cookieHeader, "X-Organization-Id": orgB }
    });
    assert.equal(hMismatch.status, 403);
    assert.equal(hMismatch.body.error.code, "CROSS_TENANT_FORBIDDEN");

    const qSessionOverride = await requestJson(
      baseUrl,
      `/api/v1/organizations/${orgA}/analytics/overview?session_token_hash=${"f".repeat(64)}`,
      { headers: { Cookie: cookieHeader } }
    );
    assert.equal(qSessionOverride.status, 400);
    assert.equal(qSessionOverride.body.error.code, "INVALID_REQUEST");

    const hSessionOverride = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, {
      headers: { Cookie: cookieHeader, "X-Session-Token-Hash": "f".repeat(64) }
    });
    assert.equal(hSessionOverride.status, 403);
    assert.equal(hSessionOverride.body.error.code, "SESSION_CONTEXT_OVERRIDE_FORBIDDEN");
  });

  assert.equal(fetchCalled, 0);
});

test("Express sanitizes signing config errors, timeouts, malformed payloads, and upstream 5xx", async () => {
  const { createBusinessApp } = await importBusinessAppModule();

  // Bad signing configuration -> 503 without leaking key
  const badConfigClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: "too-short-secret-key"
  });
  const badConfigApp = createBusinessApp({ pool: createFakePool({ role: "admin" }), nodeEnv: "test", analyticsClient: badConfigClient });
  await withServer(badConfigApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 503);
    assert.ok(!JSON.stringify(res.body).includes("too-short-secret-key"));
  });

  // Timeout (AbortError) -> 504
  const timeoutClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: testKeyBase64Url,
    timeoutMs: 100,
    fetchImpl: async (_url, { signal }) => {
      assert.ok(signal);
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
  });
  const timeoutApp = createBusinessApp({ pool: createFakePool({ role: "admin" }), nodeEnv: "test", analyticsClient: timeoutClient });
  await withServer(timeoutApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 504);
    assert.equal(res.body.error.code, "ANALYTICS_TIMEOUT");
  });

  // Malformed upstream JSON or cross-tenant upstream response -> 502
  const malformedClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: testKeyBase64Url,
    fetchImpl: async () => new Response("not-json", { status: 200 })
  });
  const malformedApp = createBusinessApp({ pool: createFakePool({ role: "admin" }), nodeEnv: "test", analyticsClient: malformedClient });
  await withServer(malformedApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "ANALYTICS_MALFORMED_RESPONSE");
  });

  const crossTenantPayloadClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: testKeyBase64Url,
    fetchImpl: async () => new Response(JSON.stringify({ organization_id: orgB }), { status: 200 })
  });
  const crossTenantApp = createBusinessApp({ pool: createFakePool({ role: "admin" }), nodeEnv: "test", analyticsClient: crossTenantPayloadClient });
  await withServer(crossTenantApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 502);
  });

  // Upstream 5xx -> 503 sanitized
  const fiveXxClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: testKeyBase64Url,
    fetchImpl: async () => new Response(JSON.stringify({ detail: "secret postgres stack" }), { status: 503 })
  });
  const fiveXxApp = createBusinessApp({ pool: createFakePool({ role: "admin" }), nodeEnv: "test", analyticsClient: fiveXxClient });
  await withServer(fiveXxApp, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, { headers: { Cookie: cookieHeader } });
    assert.equal(res.status, 503);
    assert.ok(!JSON.stringify(res.body).includes("secret postgres stack"));
  });
});

test("analytics gateway bounds response-body parsing by the same request deadline", async () => {
  const { createBusinessApp } = await importBusinessAppModule();
  let requestSignal;
  const analyticsClient = createAnalyticsServiceClient({
    origin: "http://127.0.0.1:8000",
    nodeEnv: "test",
    keyId: testKeyId,
    signingKey: testKeyBase64Url,
    timeoutMs: 100,
    fetchImpl: async (_url, init) => {
      requestSignal = init.signal;
      return {
        status: 200,
        ok: true,
        json: () => new Promise(() => {})
      };
    }
  });

  const app = createBusinessApp({ pool: createFakePool({ role: "admin" }), nodeEnv: "test", analyticsClient });
  await withServer(app, async (baseUrl) => {
    const res = await requestJson(baseUrl, `/api/v1/organizations/${orgA}/analytics/overview`, {
      headers: { Cookie: cookieHeader }
    });
    assert.equal(res.status, 504);
    assert.equal(res.body.error.code, "ANALYTICS_TIMEOUT");
    assert.ok(requestSignal?.aborted);
  });
});
