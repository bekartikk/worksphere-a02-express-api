import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  InMemoryQueueAdapter,
  WorkerRunner,
  createJobHandlers,
  createSignedWebhookSender
} from "../src/index.js";

const orgA = "4c59cc31-cdd8-46cf-9280-709885cda310";
const webhookId = "11111111-1111-4111-8111-111111111111";
const deliveryId1 = "22222222-2222-4222-8222-222222222222";
const deliveryId2 = "33333333-3333-4333-8333-333333333333";
const secret = "worker-test-webhook-signing-secret-1234";

test("worker webhook sender signs payloads with HMAC-SHA256, retries transient 503s, and blocks SSRF permanently", async () => {
  let clockMs = 1_764_800_000_000;
  const nowFn = () => clockMs;
  const deliveredRequests = [];
  let attempt = 0;

  const sender = createSignedWebhookSender({
    resolveWebhookConfig: async (organizationId, id) => {
      if (id === webhookId && organizationId === orgA) {
        return {
          id,
          organizationId: orgA,
          status: "active",
          targetUrl: "https://hooks.public-partner.example/worksphere",
          signingSecret: secret
        };
      }
      return {
        id,
        organizationId,
        status: "active",
        targetUrl: "https://rebind.public-partner.example/hook",
        signingSecret: secret
      };
    },
    lookupFn: async (host) => {
      if (host.startsWith("rebind.")) return [{ address: "169.254.169.254", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    },
    fetchImpl: async (url, init) => {
      attempt += 1;
      if (attempt === 1) return new Response("unavailable", { status: 503 });
      deliveredRequests.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
      return new Response("ok", { status: 202 });
    },
    nowSecondsFn: () => Math.floor(clockMs / 1000)
  });

  const queue = new InMemoryQueueAdapter({ nowFn, jitterRatio: 0 });
  const runner = new WorkerRunner({
    queueAdapter: queue,
    handlers: createJobHandlers({ webhookSender: sender }),
    nowFn
  });

  // Enqueue valid HTTPS delivery -> first attempt fails with retryable 503, second succeeds
  const { job: okJob } = queue.enqueue({
    jobType: "webhook.delivery",
    organizationId: orgA,
    idempotencyKey: "wh-ok-1",
    maxAttempts: 3,
    backoffBaseMs: 1000,
    payload: {
      webhookId,
      deliveryId: deliveryId1,
      targetOrigin: "https://hooks.public-partner.example",
      eventType: "task.assigned",
      body: { taskId: "t-1", status: "in_progress" }
    }
  });

  const firstRun = await runner.processOne();
  assert.equal(firstRun.status, "queued");
  assert.equal(queue.getJob(okJob.id).lastErrorCode, "UPSTREAM_HTTP_503");

  clockMs += 1500;
  const secondRun = await runner.processOne();
  assert.equal(secondRun.status, "completed");
  assert.equal(deliveredRequests.length, 1);
  assert.equal(deliveredRequests[0].redirect, "error");
  assert.equal(deliveredRequests[0].headers["X-WorkSphere-Delivery"], deliveryId1);

  const match = /^t=(\d+),v1=([0-9a-f]+)$/.exec(deliveredRequests[0].headers["X-WorkSphere-Signature"]);
  assert.ok(match);
  const expectedMac = createHmac("sha256", secret)
    .update(`${match[1]}.`)
    .update(deliveredRequests[0].body, "utf8")
    .digest("hex");
  assert.equal(match[2], expectedMac);

  // DNS rebinding to link-local metadata IP must fail immediately -> dead_lettered without retries
  const blockedId = "44444444-4444-4444-8444-444444444444";
  const { job: ssrfJob } = queue.enqueue({
    jobType: "webhook.delivery",
    organizationId: orgA,
    idempotencyKey: "wh-ssrf-1",
    maxAttempts: 3,
    payload: {
      webhookId: blockedId,
      deliveryId: deliveryId2,
      targetOrigin: "https://rebind.public-partner.example",
      eventType: "task.assigned",
      body: { taskId: "t-2" }
    }
  });

  const ssrfRun = await runner.processOne();
  assert.equal(ssrfRun.status, "dead_lettered");
  assert.equal(queue.getJob(ssrfJob.id).attemptCount, 1);
  assert.equal(queue.getJob(ssrfJob.id).lastErrorCode, "SSRF_TARGET_BLOCKED");
});

test("worker pinned HTTPS webhook sender prevents second DNS lookup, guards socket IP, and rejects redirects permanently", async () => {
  const { EventEmitter } = await import("node:events");
  let lookupCalls = 0;
  let capturedLookupOpts = null;

  function fakeHttpsRequestFor({ remoteAddress = "93.184.216.34", statusCode = 202 } = {}) {
    return function fakeReq(_url, options, onResponse) {
      capturedLookupOpts = options;
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = (err) => {
        if (err) queueMicrotask(() => req.emit("error", err));
      };
      req.end = () => {
        const socket = new EventEmitter();
        socket.remoteAddress = remoteAddress;
        req.emit("socket", socket);
        if (remoteAddress === "169.254.169.254") return;
        options.lookup("hooks.public-partner.example", { all: true }, (err, addrs) => {
          assert.equal(err, null);
          assert.deepEqual(addrs, [{ address: "93.184.216.34", family: 4 }]);
          const res = new EventEmitter();
          res.statusCode = statusCode;
          res.resume = () => {};
          onResponse(res);
          res.emit("data", Buffer.from("accepted"));
          res.emit("end");
        });
      };
      return req;
    };
  }

  const okSender = createSignedWebhookSender({
    resolveWebhookConfig: async () => ({
      id: webhookId,
      organizationId: orgA,
      status: "active",
      targetUrl: "https://hooks.public-partner.example/hook",
      signingSecret: secret
    }),
    lookupFn: async () => {
      lookupCalls += 1;
      return [{ address: "93.184.216.34", family: 4 }];
    },
    httpsRequestImpl: fakeHttpsRequestFor({ remoteAddress: "93.184.216.34", statusCode: 202 }),
    nowSecondsFn: () => 1_764_800_000
  });

  const ok = await okSender({
    organizationId: orgA,
    webhookId,
    deliveryId: deliveryId1,
    targetOrigin: "https://hooks.public-partner.example",
    eventType: "task.assigned",
    body: { taskId: "t-pin" }
  });
  assert.equal(ok.delivered, true);
  assert.equal(lookupCalls, 1);
  assert.equal(capturedLookupOpts.servername, "hooks.public-partner.example");

  const rebindSender = createSignedWebhookSender({
    resolveWebhookConfig: async () => ({
      id: webhookId,
      organizationId: orgA,
      status: "active",
      targetUrl: "https://hooks.public-partner.example/hook",
      signingSecret: secret
    }),
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    httpsRequestImpl: fakeHttpsRequestFor({ remoteAddress: "169.254.169.254", statusCode: 202 }),
    nowSecondsFn: () => 1_764_800_000
  });
  await assert.rejects(
    rebindSender({
      organizationId: orgA,
      webhookId,
      deliveryId: deliveryId2,
      targetOrigin: "https://hooks.public-partner.example",
      eventType: "task.assigned",
      body: { taskId: "t-rebind" }
    }),
    (err) => err.code === "SSRF_TARGET_BLOCKED" && err.retryable === false
  );

  const redirectSender = createSignedWebhookSender({
    resolveWebhookConfig: async () => ({
      id: webhookId,
      organizationId: orgA,
      status: "active",
      targetUrl: "https://hooks.public-partner.example/hook",
      signingSecret: secret
    }),
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    httpsRequestImpl: fakeHttpsRequestFor({ remoteAddress: "93.184.216.34", statusCode: 301 }),
    nowSecondsFn: () => 1_764_800_000
  });
  await assert.rejects(
    redirectSender({
      organizationId: orgA,
      webhookId,
      deliveryId: deliveryId2,
      targetOrigin: "https://hooks.public-partner.example",
      eventType: "task.assigned",
      body: { taskId: "t-redir" }
    }),
    (err) => err.code === "SSRF_TARGET_BLOCKED" && err.retryable === false
  );
});
