import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import {
  SsrfBlockedError,
  WebhookSignatureError,
  assertSafeOutboundWebhookUrl,
  isDisallowedIpAddress,
  resolveAndVerifySafeHost,
  signWorkSphereWebhookPayload,
  verifyGitHubWebhookSignature,
  verifySlackWebhookSignature,
  verifyWorkSphereWebhookSignature
} from "../../src/integrations/security.js";
import {
  InMemoryEmailAdapter,
  InMemoryIntegrationStore,
  InMemoryWebhookReplayStore,
  OutboundDeliveryError,
  createHttpWebhookTransport
} from "../../src/integrations/adapters.js";

const orgA = "4c59cc31-cdd8-46cf-9280-709885cda310";
const orgB = "7f113d7b-6e89-4cc4-a63e-6a8f10d8c0f2";
const ownerId = "0ef1334e-3afc-446a-bdfb-547631d8d21a";
const managerId = "660ef449-47b7-46f4-bb0e-c8b110ae62e6";
const sessionToken = "S".repeat(43);
const cookieHeader = `__Host-worksphere_session=${sessionToken}`;
const allowedOrigin = "http://127.0.0.1:3100";

async function importBusinessAppModule() {
  const prevEnv = { NODE_ENV: process.env.NODE_ENV, CORS_ORIGIN: process.env.CORS_ORIGIN };
  process.env.NODE_ENV ??= "test";
  process.env.CORS_ORIGIN ??= allowedOrigin;
  try {
    return await import("../../src/app.js");
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function createFakePool({ authenticated = true, role = "owner", memberOrgs = new Set([orgA]) } = {}) {
  const actorId = role === "owner" || role === "admin" ? ownerId : managerId;
  return {
    async query(sql) {
      if (/worksphere_auth\.authenticate_session/i.test(sql)) {
        if (!authenticated) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            session_id: "5d38e5f9-0332-4ea5-9e36-8d700fbbf500",
            user_id: actorId,
            email: "owner@example.com",
            full_name: "Owner User",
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
          if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql.trim())) {
            return { rows: [], rowCount: 0 };
          }
          if (/SELECT\s+set_config\('app\.current_session_token_hash'/i.test(sql)) {
            return { rows: [{ set_config: params[0] }], rowCount: 1 };
          }
          if (/SELECT\s+worksphere_auth\.is_current_member/i.test(sql)) {
            const targetOrg = params[0];
            currentOrg = targetOrg;
            return { rows: [{ is_member: memberOrgs.has(targetOrg) }], rowCount: 1 };
          }
          if (/SELECT\s+set_config\('app\.current_organization_id'/i.test(sql)) {
            return { rows: [{ set_config: params[0] }], rowCount: 1 };
          }
          if (/FROM\s+public\.organization_memberships/i.test(sql)) {
            const targetOrg = params[0] ?? currentOrg;
            if (!memberOrgs.has(targetOrg)) return { rows: [], rowCount: 0 };
            return { rows: [{ role, actor_id: actorId }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {}
      };
    }
  };
}

async function startServer(t, app) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

function sendHttp(baseUrl, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = httpRequest(url, { method, headers, agent: false, timeout: 3000 }, (res) => {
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
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("Request timeout")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("SSRF guard rejects non-HTTPS, credentials, metadata, private IPv4/IPv6, internal suffixes, and DNS rebinding", async () => {
  const blockedUrls = [
    "http://hooks.example.com/hook",
    "https://user:pass@hooks.example.com/hook",
    "https://hooks.example.com:8443/hook",
    "https://localhost/hook",
    "https://service.internal/hook",
    "https://metadata.google.internal/computeMetadata/v1",
    "https://169.254.169.254/latest/meta-data",
    "https://127.0.0.1/hook",
    "https://10.0.0.5/hook",
    "https://172.16.4.2/hook",
    "https://192.168.1.2/hook",
    "https://100.64.0.1/hook",
    "https://[::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://[fc00::1]/hook",
    "https://[fe80::1]/hook",
    "https://postgres/hook"
  ];
  for (const url of blockedUrls) {
    assert.throws(() => assertSafeOutboundWebhookUrl(url), SsrfBlockedError, `Expected SSRF block for ${url}`);
  }
  assert.equal(isDisallowedIpAddress("93.184.216.34"), false);
  assert.equal(isDisallowedIpAddress("2606:4700:4700::1111"), false);
  assert.equal(assertSafeOutboundWebhookUrl("https://hooks.example.com/events"), "https://hooks.example.com/events");

  await assert.rejects(
    resolveAndVerifySafeHost("https://rebind.example.com/hook", {
      lookupFn: async () => [{ address: "169.254.169.254", family: 4 }]
    }),
    SsrfBlockedError
  );
  const safe = await resolveAndVerifySafeHost("https://hooks.example.com/hook", {
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(safe.url, "https://hooks.example.com/hook");
});

test("Cryptographic webhook signing, signature verification, replay protection, and failure classification", async () => {
  const secret = "super-secret-signing-key-32-chars";
  const nowSec = 1_764_800_000;
  const payload = { event: "task.assigned", taskId: "task-123" };
  const signed = signWorkSphereWebhookPayload({ secret, payload, timestampSeconds: nowSec });

  assert.deepEqual(
    verifyWorkSphereWebhookSignature({
      secret,
      signatureHeader: signed.signatureHeader,
      rawBody: signed.rawBody,
      nowSeconds: nowSec + 10
    }),
    { verified: true, timestampSeconds: nowSec }
  );
  assert.throws(
    () => verifyWorkSphereWebhookSignature({
      secret,
      signatureHeader: signed.signatureHeader,
      rawBody: signed.rawBody,
      nowSeconds: nowSec + 301
    }),
    WebhookSignatureError
  );
  assert.throws(
    () => verifyWorkSphereWebhookSignature({
      secret,
      signatureHeader: signed.signatureHeader,
      rawBody: `${signed.rawBody} `,
      nowSeconds: nowSec
    }),
    WebhookSignatureError
  );

  // Outbound transport signs raw bytes, forbids redirects, and distinguishes retryable vs permanent failures
  let capturedInit;
  const okTransport = createHttpWebhookTransport({
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (_url, init) => {
      capturedInit = init;
      return new Response("ok", { status: 202 });
    },
    nowFn: () => nowSec
  });
  const delivery = await okTransport({
    organizationId: orgA,
    targetUrl: "https://hooks.example.com/worksphere",
    signingSecret: secret,
    eventType: "task.assigned",
    idempotencyKey: "deliv-1",
    payload: { taskId: "task-123" }
  });
  assert.equal(delivery.delivered, true);
  assert.equal(capturedInit.redirect, "error");
  assert.doesNotThrow(() => verifyWorkSphereWebhookSignature({
    secret,
    signatureHeader: capturedInit.headers["X-WorkSphere-Signature"],
    rawBody: capturedInit.body,
    nowSeconds: nowSec
  }));

  const rateLimitedTransport = createHttpWebhookTransport({
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async () => new Response("rate limited", { status: 429 })
  });
  await assert.rejects(
    rateLimitedTransport({
      organizationId: orgA,
      targetUrl: "https://hooks.example.com/worksphere",
      signingSecret: secret,
      eventType: "task.assigned",
      idempotencyKey: "deliv-429",
      payload: {}
    }),
    (err) => err instanceof OutboundDeliveryError && err.retryable === true && err.code === "UPSTREAM_HTTP_429"
  );

  const clientErrorTransport = createHttpWebhookTransport({
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async () => new Response("bad payload", { status: 400 })
  });
  await assert.rejects(
    clientErrorTransport({
      organizationId: orgA,
      targetUrl: "https://hooks.example.com/worksphere",
      signingSecret: secret,
      eventType: "task.assigned",
      idempotencyKey: "deliv-400",
      payload: {}
    }),
    (err) => err instanceof OutboundDeliveryError && err.retryable === false && err.code === "UPSTREAM_HTTP_400"
  );

  // GitHub and Slack verifiers check raw-body MACs
  const ghBody = Buffer.from('{"action":"opened"}', "utf8");
  const ghSig = `sha256=${createHmac("sha256", secret).update(ghBody).digest("hex")}`;
  assert.equal(verifyGitHubWebhookSignature({ secret, signatureHeader: ghSig, rawBody: ghBody }).verified, true);
  assert.throws(() => verifyGitHubWebhookSignature({ secret, signatureHeader: "sha256=deadbeef", rawBody: ghBody }), WebhookSignatureError);

  const slackBody = Buffer.from('{"type":"event_callback"}', "utf8");
  const slackSig = `v0=${createHmac("sha256", secret).update(`v0:${nowSec}:`).update(slackBody).digest("hex")}`;
  assert.equal(
    verifySlackWebhookSignature({
      signingSecret: secret,
      signatureHeader: slackSig,
      timestampHeader: String(nowSec),
      rawBody: slackBody,
      nowSeconds: nowSec
    }).verified,
    true
  );

  // Email test adapter rejects CRLF header injection and enforces tenant-scoped idempotency
  const email = new InMemoryEmailAdapter();
  await assert.rejects(
    email.sendTransactional({ organizationId: orgA, idempotencyKey: "e-bad", to: "user@example.com", subject: "Hi\r\nBcc: evil@attacker.test" }),
    (err) => err.code === "INVALID_SUBJECT"
  );
  const firstEmail = await email.sendTransactional({
    organizationId: orgA,
    idempotencyKey: "e-1",
    to: "Member@Example.com",
    subject: "Welcome to WorkSphere",
    data: { inviteId: "inv-1" }
  });
  const dupEmail = await email.sendTransactional({
    organizationId: orgA,
    idempotencyKey: "e-1",
    to: "Member@Example.com",
    subject: "Welcome to WorkSphere"
  });
  assert.equal(firstEmail.sent, true);
  assert.equal(dupEmail.duplicate, true);
  assert.equal(email.listByOrganization(orgB).length, 0);
});

test("HTTP integration routes enforce RBAC, secret redaction, SSRF guards, raw-body verification, and replay protection", async (t) => {
  const { createBusinessApp } = await importBusinessAppModule();
  const integrationStore = new InMemoryIntegrationStore();
  const webhookReplayStore = new InMemoryWebhookReplayStore({ nowFn: () => 1_764_800_000_000 });
  const receivedWebhooks = [];
  const fixedNowSec = 1_764_800_000;
  const fakeLookup = async (host) => {
    if (host.startsWith("rebind.")) return [{ address: "127.0.0.1", family: 4 }];
    return [{ address: "93.184.216.34", family: 4 }];
  };
  const fakeTransport = createHttpWebhookTransport({
    lookupFn: fakeLookup,
    fetchImpl: async () => new Response("ok", { status: 202 }),
    nowFn: () => fixedNowSec
  });

  // Unprovisioned fail-closed behavior
  const unprovisionedUrl = await startServer(t, createBusinessApp({
    pool: createFakePool({ role: "owner", memberOrgs: new Set([orgA]) }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {}
  }));
  const unprivRes = await sendHttp(unprovisionedUrl, `/api/v1/organizations/${orgA}/integrations`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(unprivRes.status, 503);

  // Provisioned DB-free app for owner vs manager & inbound webhooks
  const ownerUrl = await startServer(t, createBusinessApp({
    pool: createFakePool({ role: "owner", memberOrgs: new Set([orgA]) }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    integrationStore,
    webhookReplayStore,
    webhookTransport: fakeTransport,
    integrationLookupFn: fakeLookup,
    webhookNowSecondsFn: () => fixedNowSec,
    onVerifiedWebhook: async (evt) => receivedWebhooks.push(evt)
  }));

  const managerUrl = await startServer(t, createBusinessApp({
    pool: createFakePool({ role: "manager", memberOrgs: new Set([orgA]) }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    integrationStore
  }));

  // Manager cannot list or create integrations (403)
  const mgrList = await sendHttp(managerUrl, `/api/v1/organizations/${orgA}/integrations`, { headers: { Cookie: cookieHeader } });
  assert.equal(mgrList.status, 403);

  // SSRF at registration is rejected (literal loopback + DNS rebinding)
  const ssrfLiteral = await sendHttp(ownerUrl, `/api/v1/organizations/${orgA}/integrations/webhooks`, {
    method: "POST",
    headers: { Cookie: cookieHeader, Origin: allowedOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "webhook",
      name: "Bad Loopback",
      targetUrl: "https://127.0.0.1/hook",
      events: ["task.assigned"],
      signingSecret: "a-very-strong-secret-key"
    })
  });
  assert.equal(ssrfLiteral.status, 400);
  assert.equal(ssrfLiteral.json.error.code, "SSRF_TARGET_BLOCKED");

  const ssrfRebind = await sendHttp(ownerUrl, `/api/v1/organizations/${orgA}/integrations/webhooks`, {
    method: "POST",
    headers: { Cookie: cookieHeader, Origin: allowedOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "webhook",
      name: "Rebind Target",
      targetUrl: "https://rebind.partner.example/hook",
      events: ["task.assigned"],
      signingSecret: "a-very-strong-secret-key"
    })
  });
  assert.equal(ssrfRebind.status, 400);
  assert.equal(ssrfRebind.json.error.code, "SSRF_TARGET_BLOCKED");

  // Valid owner registration returns sanitized record without exposing signingSecret
  const secretA = "orgA-webhook-secret-value-1234";
  const createdRes = await sendHttp(ownerUrl, `/api/v1/organizations/${orgA}/integrations/webhooks`, {
    method: "POST",
    headers: { Cookie: cookieHeader, Origin: allowedOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "webhook",
      name: "Partner Sync",
      targetUrl: "https://hooks.partner.example/worksphere",
      events: ["task.assigned", "integration.test"],
      signingSecret: secretA
    })
  });
  assert.equal(createdRes.status, 201);
  assert.equal(createdRes.json.integration.hasSigningSecret, true);
  assert.equal(createdRes.json.integration.signingSecret, undefined);
  assert.doesNotMatch(createdRes.text, new RegExp(secretA));

  // Cross-tenant test trigger from orgB context (or non-member) is rejected; owner in orgA triggers test delivery
  const testDelivery = await sendHttp(
    ownerUrl,
    `/api/v1/organizations/${orgA}/integrations/webhooks/${createdRes.json.integration.id}/test`,
    { method: "POST", headers: { Cookie: cookieHeader, Origin: allowedOrigin } }
  );
  assert.equal(testDelivery.status, 200);
  assert.equal(testDelivery.json.delivery.delivered, true);

  // Inbound WorkSphere webhook verifies raw body signature, prevents replay and tenant spoofing
  const inboundPayload = JSON.stringify({ event: "task.assigned", taskId: "t-99", organizationId: orgA });
  const inboundSig = signWorkSphereWebhookPayload({
    secret: secretA,
    payload: inboundPayload,
    timestampSeconds: fixedNowSec
  });

  const acceptedWebhook = await sendHttp(ownerUrl, `/api/v1/integrations/webhooks/worksphere/${orgA}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkSphere-Signature": inboundSig.signatureHeader,
      "X-WorkSphere-Delivery": "deliv-unique-1",
      "X-WorkSphere-Event": "task.assigned"
    },
    body: inboundPayload
  });
  assert.equal(acceptedWebhook.status, 202);
  assert.equal(receivedWebhooks.length, 1);

  // Replaying same delivery ID returns 409 DUPLICATE_DELIVERY
  const replayedWebhook = await sendHttp(ownerUrl, `/api/v1/integrations/webhooks/worksphere/${orgA}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkSphere-Signature": inboundSig.signatureHeader,
      "X-WorkSphere-Delivery": "deliv-unique-1"
    },
    body: inboundPayload
  });
  assert.equal(replayedWebhook.status, 409);

  // Tampered payload rejected with 401
  const badSig = await sendHttp(ownerUrl, `/api/v1/integrations/webhooks/worksphere/${orgA}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkSphere-Signature": inboundSig.signatureHeader,
      "X-WorkSphere-Delivery": "deliv-tampered"
    },
    body: '{"event":"task.assigned","taskId":"tampered"}'
  });
  assert.equal(badSig.status, 401);

  // Signed body attempting cross-tenant organizationId injection -> 403
  const crossTenantBody = JSON.stringify({ event: "task.assigned", organizationId: orgB });
  const crossTenantSig = signWorkSphereWebhookPayload({
    secret: secretA,
    payload: crossTenantBody,
    timestampSeconds: fixedNowSec
  });
  const crossTenantRes = await sendHttp(ownerUrl, `/api/v1/integrations/webhooks/worksphere/${orgA}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WorkSphere-Signature": crossTenantSig.signatureHeader,
      "X-WorkSphere-Delivery": "deliv-cross-tenant"
    },
    body: crossTenantBody
  });
  assert.equal(crossTenantRes.status, 403);

  // GitHub inbound integration verifies X-Hub-Signature-256
  const ghSecret = "github-webhook-secret-orgA-9999";
  integrationStore.register({
    organizationId: orgA,
    provider: "github",
    name: "GitHub Issues",
    targetUrl: null,
    events: ["task.created"],
    signingSecret: ghSecret,
    createdByUserId: ownerId
  });
  const ghRaw = '{"action":"opened","issue":{"number":42}}';
  const ghMac = `sha256=${createHmac("sha256", ghSecret).update(ghRaw, "utf8").digest("hex")}`;
  const ghRes = await sendHttp(ownerUrl, `/api/v1/integrations/webhooks/github/${orgA}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Hub-Signature-256": ghMac,
      "X-GitHub-Delivery": "gh-deliv-1",
      "X-GitHub-Event": "issues"
    },
    body: ghRaw
  });
  assert.equal(ghRes.status, 202);
  assert.equal(receivedWebhooks.length, 2);
});

test("Outbound HTTPS webhook transport pins verified DNS IPs, verifies socket remoteAddress, and blocks redirects", async () => {
  const { EventEmitter } = await import("node:events");
  const secret = "pinned-transport-secret-key-1234";
  let dnsLookupCount = 0;
  let capturedOptions = null;

  function makeFakeHttpsRequest({ remoteAddress = "93.184.216.34", statusCode = 202 } = {}) {
    return function fakeHttpsRequest(_url, options, onResponse) {
      capturedOptions = options;
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = (err) => {
        if (err) queueMicrotask(() => req.emit("error", err));
      };
      req.end = () => {
        const socket = new EventEmitter();
        socket.remoteAddress = remoteAddress;
        req.emit("socket", socket);
        if (isDisallowedIpAddress(remoteAddress)) return;

        // Exercise pinned lookup for both single and all-address signatures
        options.lookup("hooks.example.com", { all: true }, (allErr, records) => {
          assert.equal(allErr, null);
          assert.deepEqual(records, [{ address: "93.184.216.34", family: 4 }]);
          options.lookup("hooks.example.com", (singleErr, addr, fam) => {
            assert.equal(singleErr, null);
            assert.equal(addr, "93.184.216.34");
            assert.equal(fam, 4);
            const res = new EventEmitter();
            res.statusCode = statusCode;
            res.resume = () => {};
            onResponse(res);
            res.emit("data", Buffer.from('{"ok":true}'));
            res.emit("end");
          });
        });
      };
      return req;
    };
  }

  const transport = createHttpWebhookTransport({
    lookupFn: async () => {
      dnsLookupCount += 1;
      return [{ address: "93.184.216.34", family: 4 }];
    },
    httpsRequestImpl: makeFakeHttpsRequest({ remoteAddress: "93.184.216.34", statusCode: 202 }),
    nowFn: () => 1_764_800_000
  });

  const ok = await transport({
    organizationId: orgA,
    targetUrl: "https://hooks.example.com/events",
    signingSecret: secret,
    eventType: "task.assigned",
    idempotencyKey: "pinned-ok-1",
    payload: { taskId: "t-1" }
  });
  assert.equal(ok.delivered, true);
  assert.equal(dnsLookupCount, 1);
  assert.equal(capturedOptions.servername, "hooks.example.com");
  assert.equal(capturedOptions.rejectUnauthorized, true);
  assert.equal(capturedOptions.agent, false);

  // Socket connecting to private/loopback IP must abort immediately as non-retryable SSRF
  const socketBlockTransport = createHttpWebhookTransport({
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    httpsRequestImpl: makeFakeHttpsRequest({ remoteAddress: "127.0.0.1", statusCode: 202 }),
    nowFn: () => 1_764_800_000
  });
  await assert.rejects(
    socketBlockTransport({
      organizationId: orgA,
      targetUrl: "https://hooks.example.com/events",
      signingSecret: secret,
      eventType: "task.assigned",
      idempotencyKey: "pinned-sock-block",
      payload: { taskId: "t-2" }
    }),
    (err) => err instanceof OutboundDeliveryError && err.code === "SSRF_TARGET_BLOCKED" && err.retryable === false
  );

  // Redirect responses (302) must fail permanently without following Location
  const redirectTransport = createHttpWebhookTransport({
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    httpsRequestImpl: makeFakeHttpsRequest({ remoteAddress: "93.184.216.34", statusCode: 302 }),
    nowFn: () => 1_764_800_000
  });
  await assert.rejects(
    redirectTransport({
      organizationId: orgA,
      targetUrl: "https://hooks.example.com/events",
      signingSecret: secret,
      eventType: "task.assigned",
      idempotencyKey: "pinned-redir-block",
      payload: { taskId: "t-3" }
    }),
    (err) => err instanceof OutboundDeliveryError && err.code === "SSRF_TARGET_BLOCKED" && err.retryable === false
  );
});

test("migration 0011, envelope encryption, Postgres stores, Slack/DELETE routes, and transport errors work consistently", async (t) => {
  const { readFile } = await import("node:fs/promises");
  const pathMod = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { createIntegrationSecretCipher } = await import("../../src/integrations/encryption.js");
  const { PostgresIntegrationStore, PostgresWebhookReplayStore } = await import("../../src/integrations/postgres-store.js");
  const { unwrapMigrationTransaction } = await import("../../src/db/migration-runner.js");

  const migrationPath = pathMod.default.resolve(pathMod.default.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations/0011_tenant_integrations.sql");
  const sql = await readFile(migrationPath, "utf8");
  assert.doesNotThrow(() => unwrapMigrationTransaction(sql));
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(sql, /\n\s*COMMIT\s*;\s*$/i);
  assert.match(sql, /CREATE TABLE public\.tenant_integrations\b/i);
  assert.match(sql, /CREATE TABLE public\.webhook_replay_ledger\b/i);
  assert.match(sql, /PRIMARY KEY\s*\(\s*provider,\s*organization_id,\s*integration_id,\s*delivery_id\s*\)/i);
  assert.match(sql, /FOREIGN KEY\s*\(\s*integration_id,\s*organization_id\s*\)\s*REFERENCES public\.tenant_integrations\s*\(\s*id,\s*organization_id\s*\)/i);
  assert.match(sql, /ALTER TABLE public\.tenant_integrations FORCE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.webhook_replay_ledger FORCE ROW LEVEL SECURITY/i);
  assert.match(sql, /REVOKE ALL PRIVILEGES ON TABLE public\.tenant_integrations, public\.webhook_replay_ledger/i);
  assert.doesNotMatch(sql, /GRANT SELECT \([^)]*encrypted_signing_secret/i);
  assert.match(sql, /tenant_integrations_revoked_status_check\s+CHECK\s*\(\s*revoked_at IS NULL OR status = 'disabled'\s*\)/i);
  assert.match(sql, /CREATE POLICY tenant_integrations_admin_update[\s\S]*USING\s*\([\s\S]*AND revoked_at IS NULL\s*\)\s*WITH CHECK\s*\([\s\S]*AND \(revoked_at IS NULL OR status = 'disabled'\)/i);
  assert.match(sql, /WHEN normalized_provider = 'github' THEN pg_catalog\.greatest\(requested_ttl_seconds, 86400\)/i);

  // Envelope AES-256-GCM encryption binds tenant + provider and detects tampering
  const cipher = createIntegrationSecretCipher({
    activeKeyId: "k1",
    activeKey: Buffer.alloc(32, 0x42).toString("base64url")
  });
  const encrypted = cipher.encrypt({
    plaintextSecret: "webhook-secret-plaintext-1234",
    organizationId: orgA,
    provider: "webhook"
  });
  assert.equal(cipher.decrypt({ ...encrypted, organizationId: orgA, provider: "webhook" }), "webhook-secret-plaintext-1234");
  assert.throws(() => cipher.decrypt({ ...encrypted, organizationId: orgB, provider: "webhook" }), /Failed to verify/);
  assert.throws(() => cipher.decrypt({ ...encrypted, organizationId: orgA, provider: "slack" }), /Failed to verify/);

  // PostgresIntegrationStore never returns encrypted columns on list/register and decrypts only via getForDelivery / inbound lookup
  const executedQueries = [];
  const fakePgClient = {
    async query(queryText, params) {
      executedQueries.push({ queryText: String(queryText), params });
      if (/INSERT INTO public\.tenant_integrations/i.test(queryText)) {
        return {
          rows: [{
            id: "99999999-9999-4999-8999-000000000099",
            organization_id: orgA,
            provider: "webhook",
            name: "PG Partner",
            status: "active",
            target_url: "https://hooks.partner.example/pg",
            events: ["task.assigned"],
            secret_fingerprint: "abcd1234ef56",
            created_by_user_id: ownerId,
            created_at: new Date("2026-12-04T12:00:00Z")
          }]
        };
      }
      if (/FROM public\.tenant_integrations/i.test(queryText)) {
        return { rows: [] };
      }
      if (/load_tenant_webhook_delivery_secret/i.test(queryText)) {
        return {
          rows: [{
            id: "99999999-9999-4999-8999-000000000099",
            organization_id: orgA,
            provider: "webhook",
            status: "active",
            target_url: "https://hooks.partner.example/pg",
            encrypted_signing_secret: encrypted.envelope,
            encryption_key_id: encrypted.keyId
          }]
        };
      }
      if (/record_webhook_replay_delivery/i.test(queryText)) {
        return { rows: [{ accepted: true, reason: "RECORDED" }] };
      }
      return { rows: [] };
    }
  };
  const pgStore = new PostgresIntegrationStore({ pool: fakePgClient, secretCipher: cipher });
  const createdPg = await pgStore.register({
    organizationId: orgA,
    provider: "webhook",
    name: "PG Partner",
    targetUrl: "https://hooks.partner.example/pg",
    events: ["task.assigned"],
    signingSecret: "webhook-secret-plaintext-1234",
    createdByUserId: ownerId
  }, { client: fakePgClient });
  assert.equal(createdPg.hasSigningSecret, true);
  assert.equal(createdPg.signingSecret, undefined);
  assert.doesNotMatch(executedQueries[0].queryText, /RETURNING[^;]*encrypted_signing_secret/i);

  const deliveryTarget = await pgStore.getForDelivery(orgA, "99999999-9999-4999-8999-000000000099", { client: fakePgClient });
  assert.equal(deliveryTarget.signingSecret, "webhook-secret-plaintext-1234");

  const testIntegrationId = "99999999-9999-4999-8999-000000000099";
  const secondIntegrationId = "99999999-9999-4999-8999-000000000100";
  const pgReplay = new PostgresWebhookReplayStore({ pool: fakePgClient, ttlSeconds: 300 });
  assert.deepEqual(
    await pgReplay.recordOnce({
      provider: "github",
      organizationId: orgA,
      integrationId: testIntegrationId,
      deliveryId: "gh-1"
    }),
    { accepted: true, reason: "RECORDED" }
  );
  const replayCall = executedQueries.find((q) => /record_webhook_replay_delivery/i.test(q.queryText));
  assert.deepEqual(replayCall.params, ["github", orgA, testIntegrationId, "gh-1", 86400], "github replay TTL must be clamped to >= 86400 seconds and scoped by integrationId");

  await pgReplay.recordOnce({
    provider: "worksphere",
    organizationId: orgA,
    integrationId: testIntegrationId,
    deliveryId: "ws-1"
  });
  const wsReplayCall = executedQueries.filter((q) => /record_webhook_replay_delivery/i.test(q.queryText))[1];
  assert.deepEqual(wsReplayCall.params, ["worksphere", orgA, testIntegrationId, "ws-1", 300]);
  await assert.rejects(
    () => pgReplay.recordOnce({ provider: "github", organizationId: orgA, deliveryId: "missing-int" }),
    /Valid UUID/
  );

  // InMemoryWebhookReplayStore isolates deliveries per integrationId and preserves github TTL >= 86400s
  let memClockMs = 1_764_800_000_000;
  const ttlReplayStore = new InMemoryWebhookReplayStore({ ttlMs: 300_000, nowFn: () => memClockMs });
  assert.equal(
    ttlReplayStore.recordOnce({ provider: "github", organizationId: orgA, integrationId: testIntegrationId, deliveryId: "gh-ttl-1" }).accepted,
    true
  );
  assert.equal(
    ttlReplayStore.recordOnce({ provider: "github", organizationId: orgA, integrationId: secondIntegrationId, deliveryId: "gh-ttl-1" }).accepted,
    true,
    "different integrations in the same tenant may receive the same deliveryId independently"
  );
  memClockMs += 3_600_000; // +1 hour (well past 300s)
  assert.deepEqual(
    ttlReplayStore.recordOnce({ provider: "github", organizationId: orgA, integrationId: testIntegrationId, deliveryId: "gh-ttl-1" }),
    { accepted: false, reason: "DUPLICATE_DELIVERY" }
  );

  // Single findInboundProviderSecret call handles worksphere -> webhook fallback without duplicate lookups
  let inboundLookupCalls = 0;
  const singleLookupStore = {
    findInboundProviderSecret(orgId, providerArg) {
      inboundLookupCalls += 1;
      assert.equal(orgId, orgA);
      assert.equal(providerArg, "worksphere");
      return null;
    }
  };
  const { createBusinessApp: buildBusinessApp } = await importBusinessAppModule();
  const singleLookupUrl = await startServer(t, buildBusinessApp({
    pool: createFakePool({ role: "owner", memberOrgs: new Set([orgA]) }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    integrationStore: singleLookupStore,
    webhookReplayStore: ttlReplayStore
  }));
  const missingWsWebhook = await sendHttp(singleLookupUrl, `/api/v1/integrations/webhooks/worksphere/${orgA}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"event":"task.assigned"}'
  });
  assert.equal(missingWsWebhook.status, 404);
  assert.equal(inboundLookupCalls, 1, "worksphere inbound route must not issue a redundant second webhook lookup");

  // Consistent 302 redirect handling when fetchImpl resolves instead of throwing
  const fetchRedirectTransport = createHttpWebhookTransport({
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async () => new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/" } })
  });
  await assert.rejects(
    fetchRedirectTransport({
      organizationId: orgA,
      targetUrl: "https://hooks.example.com/events",
      signingSecret: "pinned-transport-secret-key-1234",
      eventType: "task.assigned",
      idempotencyKey: "fetch-302-redir",
      payload: {}
    }),
    (err) => err instanceof OutboundDeliveryError && err.code === "SSRF_TARGET_BLOCKED" && err.status === 400 && err.retryable === false
  );

  // Inbound Slack webhook HTTP route + replay + owner DELETE /:integrationId
  const { createBusinessApp } = await importBusinessAppModule();
  const integrationStore = new InMemoryIntegrationStore();
  const replayStore = new InMemoryWebhookReplayStore({ nowFn: () => 1_764_800_000_000 });
  const receivedSlack = [];
  const slackSecret = "slack-signing-secret-orgA-9999";
  const slackCreated = integrationStore.register({
    organizationId: orgA,
    provider: "slack",
    name: "Slack Alerts",
    targetUrl: "https://hooks.slack.example/services/T/B/X",
    events: ["task.assigned"],
    signingSecret: slackSecret,
    createdByUserId: ownerId
  });
  const ownerUrl = await startServer(t, createBusinessApp({
    pool: createFakePool({ role: "owner", memberOrgs: new Set([orgA]) }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    integrationStore,
    webhookReplayStore: replayStore,
    webhookTransport: null,
    webhookNowSecondsFn: () => 1_764_800_000,
    onVerifiedWebhook: async (evt) => receivedSlack.push(evt)
  }));

  // Transport unconfigured -> 503 WEBHOOK_TRANSPORT_UNAVAILABLE
  const noTransportTestRes = await sendHttp(
    ownerUrl,
    `/api/v1/organizations/${orgA}/integrations/webhooks/${slackCreated.id}/test`,
    { method: "POST", headers: { Cookie: cookieHeader, Origin: allowedOrigin } }
  );
  assert.equal(noTransportTestRes.status, 503);
  assert.equal(noTransportTestRes.json.error.code, "WEBHOOK_TRANSPORT_UNAVAILABLE");

  // Valid Slack signed inbound webhook -> 202, replay -> 409
  const slackRaw = '{"type":"event_callback","event":"task.assigned"}';
  const slackTs = "1764800000";
  const slackSig = `v0=${createHmac("sha256", slackSecret).update(`v0:${slackTs}:`).update(slackRaw, "utf8").digest("hex")}`;
  const slackRes = await sendHttp(ownerUrl, `/api/v1/integrations/webhooks/slack/${orgA}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Slack-Request-Timestamp": slackTs,
      "X-Slack-Signature": slackSig
    },
    body: slackRaw
  });
  assert.equal(slackRes.status, 202);
  assert.equal(receivedSlack.length, 1);

  const slackReplay = await sendHttp(ownerUrl, `/api/v1/integrations/webhooks/slack/${orgA}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Slack-Request-Timestamp": slackTs,
      "X-Slack-Signature": slackSig
    },
    body: slackRaw
  });
  assert.equal(slackReplay.status, 409);

  // DELETE integration -> 204, second DELETE -> 404
  const del1 = await sendHttp(ownerUrl, `/api/v1/organizations/${orgA}/integrations/${slackCreated.id}`, {
    method: "DELETE",
    headers: { Cookie: cookieHeader, Origin: allowedOrigin }
  });
  assert.equal(del1.status, 204);
  const del2 = await sendHttp(ownerUrl, `/api/v1/organizations/${orgA}/integrations/${slackCreated.id}`, {
    method: "DELETE",
    headers: { Cookie: cookieHeader, Origin: allowedOrigin }
  });
  assert.equal(del2.status, 404);
});

test("integration-scoped inbound routing handles multiple active integrations fail-closed without leaking cross-tenant state", async (t) => {
  const { createIntegrationSecretCipher } = await import("../../src/integrations/encryption.js");
  const { PostgresIntegrationStore } = await import("../../src/integrations/postgres-store.js");
  const { createBusinessApp } = await importBusinessAppModule();

  const fixedNowSec = 1_764_800_000;
  const integrationStore = new InMemoryIntegrationStore();
  const replayStore = new InMemoryWebhookReplayStore({ nowFn: () => fixedNowSec * 1000 });
  const verifiedDeliveries = [];

  const secretGh1 = "github-secret-integration-one-1111";
  const secretGh2 = "github-secret-integration-two-2222";
  const secretSlackOrgB = "slack-secret-org-b-integration-3333";

  const gh1 = integrationStore.register({
    organizationId: orgA,
    provider: "github",
    name: "GitHub Repo 1",
    targetUrl: null,
    events: ["task.created"],
    signingSecret: secretGh1,
    createdByUserId: ownerId
  });
  const slackOrgB = integrationStore.register({
    organizationId: orgB,
    provider: "slack",
    name: "Org B Slack",
    targetUrl: null,
    events: ["task.assigned"],
    signingSecret: secretSlackOrgB,
    createdByUserId: ownerId
  });

  const appUrl = await startServer(t, createBusinessApp({
    pool: createFakePool({ role: "owner", memberOrgs: new Set([orgA]) }),
    nodeEnv: "test",
    corsOrigins: [allowedOrigin],
    authServiceOrigin: "http://127.0.0.1:4100",
    checkDatabaseFn: async () => {},
    integrationStore,
    webhookReplayStore: replayStore,
    webhookNowSecondsFn: () => fixedNowSec,
    onVerifiedWebhook: async (evt) => verifiedDeliveries.push(evt)
  }));

  // 1. Single matching active integration: legacy route succeeds and attributes exact integrationId
  const payload1 = '{"action":"opened","repo":1}';
  const sig1 = `sha256=${createHmac("sha256", secretGh1).update(payload1, "utf8").digest("hex")}`;
  const legacySingle = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig1, "X-GitHub-Delivery": "deliv-legacy-1" },
    body: payload1
  });
  assert.equal(legacySingle.status, 202);
  assert.equal(legacySingle.json.integrationId, gh1.id);
  assert.equal(verifiedDeliveries[0].integrationId, gh1.id);

  // Replay protection holds across legacy -> scoped route formats for the same deliveryId
  const crossRouteReplay = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh1.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig1, "X-GitHub-Delivery": "deliv-legacy-1" },
    body: payload1
  });
  assert.equal(crossRouteReplay.status, 409);

  // 2. Register a second active GitHub integration in orgA -> legacy route fails closed with 409 AMBIGUOUS_INTEGRATION
  const gh2 = integrationStore.register({
    organizationId: orgA,
    provider: "github",
    name: "GitHub Repo 2",
    targetUrl: null,
    events: ["task.assigned"],
    signingSecret: secretGh2,
    createdByUserId: ownerId
  });

  const payload2 = '{"action":"closed","repo":2}';
  const sig2 = `sha256=${createHmac("sha256", secretGh2).update(payload2, "utf8").digest("hex")}`;
  const ambiguousRes = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig2, "X-GitHub-Delivery": "deliv-ambig" },
    body: payload2
  });
  assert.equal(ambiguousRes.status, 409);
  assert.equal(ambiguousRes.json.error.code, "AMBIGUOUS_INTEGRATION");
  assert.doesNotMatch(ambiguousRes.text, new RegExp(`${gh1.id}|${gh2.id}|${secretGh1}|${secretGh2}`));

  // 3. Integration-scoped route routes directly to gh2 and NEVER falls back to try gh1's secret
  const wrongKeyForGh2 = `sha256=${createHmac("sha256", secretGh1).update(payload2, "utf8").digest("hex")}`;
  const keyMismatchRes = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": wrongKeyForGh2, "X-GitHub-Delivery": "deliv-wrong-key" },
    body: payload2
  });
  assert.equal(keyMismatchRes.status, 401);

  const scopedGh2Res = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig2, "X-GitHub-Delivery": "deliv-scoped-gh2" },
    body: payload2
  });
  assert.equal(scopedGh2Res.status, 202);
  assert.equal(scopedGh2Res.json.integrationId, gh2.id);
  assert.equal(verifiedDeliveries[1].integrationId, gh2.id);

  // Scoped -> scoped replay check (same integrationId + same deliveryId rejected)
  const scopedReplay = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig2, "X-GitHub-Delivery": "deliv-scoped-gh2" },
    body: payload2
  });
  assert.equal(scopedReplay.status, 409);

  // Same deliveryId already recorded on gh1 IS accepted independently on gh2, while replaying on gh2 fails with 409
  const sharedDeliverySigGh2 = `sha256=${createHmac("sha256", secretGh2).update(payload1, "utf8").digest("hex")}`;
  const gh2SharedDelivery = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sharedDeliverySigGh2, "X-GitHub-Delivery": "deliv-legacy-1" },
    body: payload1
  });
  assert.equal(gh2SharedDelivery.status, 202);
  assert.equal(gh2SharedDelivery.json.integrationId, gh2.id);

  const gh2SharedReplay = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sharedDeliverySigGh2, "X-GitHub-Delivery": "deliv-legacy-1" },
    body: payload1
  });
  assert.equal(gh2SharedReplay.status, 409);

  // 4. Malformed integrationId UUID rejected with 400 INVALID_REQUEST before secret lookup
  const malformedIdRes = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/not-a-uuid`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload2
  });
  assert.equal(malformedIdRes.status, 400);
  assert.equal(malformedIdRes.json.error.code, "INVALID_REQUEST");

  // 5. Wrong tenant (orgB integration ID queried via orgA) -> 404 without leaking orgB integration/secret
  const wrongTenantRes = await sendHttp(appUrl, `/api/v1/integrations/webhooks/slack/${orgA}/${slackOrgB.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"event":"x"}'
  });
  assert.equal(wrongTenantRes.status, 404);
  assert.doesNotMatch(wrongTenantRes.text, new RegExp(`${slackOrgB.id}|${secretSlackOrgB}`));

  // 6. Wrong provider (/slack/orgA/<gh2.id>) -> 404
  const wrongProviderRes = await sendHttp(appUrl, `/api/v1/integrations/webhooks/slack/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"event":"x"}'
  });
  assert.equal(wrongProviderRes.status, 404);

  // 7. Inactive (status="disabled") integration -> 404
  const gh2Internal = integrationStore.getForTenant(orgA, gh2.id);
  gh2Internal.status = "disabled";
  const inactiveRes = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig2, "X-GitHub-Delivery": "deliv-inactive" },
    body: payload2
  });
  assert.equal(inactiveRes.status, 404);

  // Also test soft-revoked timestamp on an integration record -> 404, leaving only gh1 active
  gh2Internal.status = "active";
  gh2Internal.revokedAt = new Date().toISOString();
  const revokedRes = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}/${gh2.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig2, "X-GitHub-Delivery": "deliv-revoked" },
    body: payload2
  });
  assert.equal(revokedRes.status, 404);

  // With gh2 inactive/revoked, gh1 is again the sole active GitHub integration -> legacy route succeeds
  const backToSingle = await sendHttp(appUrl, `/api/v1/integrations/webhooks/github/${orgA}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig1, "X-GitHub-Delivery": "deliv-sole-again" },
    body: payload1
  });
  assert.equal(backToSingle.status, 202);
  assert.equal(backToSingle.json.integrationId, gh1.id);

  // 8. PostgresIntegrationStore.findInboundProviderSecret contract: ambiguous vs scoped vs invalid UUID
  const cipher = createIntegrationSecretCipher({
    activeKeyId: "k1",
    activeKey: Buffer.alloc(32, 0x24).toString("base64url")
  });
  const enc = cipher.encrypt({ plaintextSecret: secretGh2, organizationId: orgA, provider: "github" });
  const sqlCalls = [];
  const pgStore = new PostgresIntegrationStore({
    secretCipher: cipher,
    pool: {
      async query(sql, params) {
        sqlCalls.push({ sql: String(sql), params });
        if (params[2] === null) {
          return { rows: [{ id: null, organization_id: null, provider: null, encrypted_signing_secret: null, encryption_key_id: null, ambiguous: true }] };
        }
        return {
          rows: [{
            id: params[2],
            organization_id: orgA,
            provider: "github",
            encrypted_signing_secret: enc.envelope,
            encryption_key_id: enc.keyId,
            ambiguous: false
          }]
        };
      }
    }
  });
  assert.deepEqual(await pgStore.findInboundProviderSecret(orgA, "github"), { ambiguous: true });
  const pgScoped = await pgStore.findInboundProviderSecret(orgA, "github", { integrationId: gh2.id });
  assert.equal(pgScoped.id, gh2.id);
  assert.equal(pgScoped.signingSecret, secretGh2);
  assert.equal(pgScoped.ambiguous, false);
  await assert.rejects(() => pgStore.findInboundProviderSecret(orgA, "github", { integrationId: "bad-id" }), /Valid UUID/);
});
