import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { resolveAuthBindAddress, resolveAuthServiceConfig } from "../../src/auth-service/config.js";
import { createAuthServiceApp, isTrustedAuthReadinessPeer } from "../../src/auth-service/app.js";
import { isAuthenticationPath, proxyAuthenticationRequest, validateAuthServiceOrigin } from "../../src/gateway/auth-proxy.js";

const base = {
  NODE_ENV: "development",
  WORKSPHERE_AUTH_DATABASE_URL: "postgres://local-placeholder",
  WORKSPHERE_AUTH_TICKET_KEY_ID: "local-key-1",
  WORKSPHERE_AUTH_ENVIRONMENT_ID: "dev-local",
  WORKSPHERE_AUTH_EXPECTED_DATABASE: "worksphere_local_test",
  WORKSPHERE_AUTH_TICKET_KEY: Buffer.alloc(32, 1).toString("base64url"),
  WORKSPHERE_AUTH_TICKET_AUDIENCE: "worksphere:dev-local:worksphere_local_test"
};

test("auth process requires isolated config and never falls back to DATABASE_URL", () => {
  const { ticketKey, ...config } = resolveAuthServiceConfig(base);
  assert.equal(config.databaseUrl, base.WORKSPHERE_AUTH_DATABASE_URL);
  assert.equal(config.ticketKeyId, "local-key-1");
  assert.equal(config.ticketAudience, "worksphere:dev-local:worksphere_local_test");
  assert.equal(config.expectedDatabase, "worksphere_local_test");
  assert.equal(config.environmentId, "dev-local");
  assert.equal(config.port, 4100);
  assert.deepEqual(config.trustedGatewayAddresses, ["127.0.0.1", "::1"]);
  assert.equal(config.bindAddress, "127.0.0.1");
  assert.equal(config.enableRefreshTokens, false);
  ticketKey.fill(0);
  assert.throws(() => resolveAuthServiceConfig({ ...base, WORKSPHERE_AUTH_DATABASE_URL: undefined, DATABASE_URL: "ignored" }), /WORKSPHERE_AUTH_DATABASE_URL/);
});

test("production auth binds only an assigned private interface and fails closed on ambiguity", () => {
  const interfaces = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    eth0: [{ address: "10.42.0.7", family: "IPv4", internal: false }]
  };
  assert.equal(resolveAuthBindAddress(undefined, "production", interfaces), "10.42.0.7");
  assert.equal(resolveAuthBindAddress("10.42.0.7", "production", interfaces), "10.42.0.7");
  assert.equal(resolveAuthBindAddress(undefined, "development", interfaces), "127.0.0.1");
  assert.throws(() => resolveAuthBindAddress("0.0.0.0", "production", interfaces), /assigned private interface/u);
  assert.throws(() => resolveAuthBindAddress("127.0.0.1", "production", interfaces), /assigned private interface/u);
  assert.throws(() => resolveAuthBindAddress("10.42.0.8", "production", interfaces), /assigned private interface/u);
  assert.throws(() => resolveAuthBindAddress(undefined, "production", {
    ...interfaces, eth1: [{ address: "10.42.1.9", family: "IPv4", internal: false }]
  }), /exactly one detectable private interface/u);
});

test("co-located production auth binds only to loopback and trusts only its loopback gateway", () => {
  const { ticketKey, ...config } = resolveAuthServiceConfig({
    ...base,
    NODE_ENV: "production",
    CORS_ORIGINS: "https://app.example",
    WORKSPHERE_AUTH_COLOCATED: "1",
    WORKSPHERE_AUTH_BIND_ADDRESS: "127.0.0.1",
    WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES: "127.0.0.1"
  }, { interfaces: {} });
  assert.equal(config.bindAddress, "127.0.0.1");
  assert.deepEqual(config.trustedGatewayAddresses, ["127.0.0.1"]);
  assert.equal(config.colocated, true);
  ticketKey.fill(0);

  assert.throws(() => resolveAuthServiceConfig({
    ...base,
    NODE_ENV: "production",
    CORS_ORIGINS: "https://app.example",
    WORKSPHERE_AUTH_COLOCATED: "1",
    WORKSPHERE_AUTH_BIND_ADDRESS: "0.0.0.0",
    WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES: "127.0.0.1"
  }), /bind exactly to 127.0.0.1/u);
  assert.throws(() => resolveAuthServiceConfig({
    ...base,
    NODE_ENV: "production",
    CORS_ORIGINS: "https://app.example",
    WORKSPHERE_AUTH_COLOCATED: "1",
    WORKSPHERE_AUTH_BIND_ADDRESS: "127.0.0.1",
    WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES: "127.0.0.1,10.1.0.4"
  }), /trust only the loopback business gateway/u);
});

test("auth refresh tokens require the explicit enable setting", () => {
  const { ticketKey, ...config } = resolveAuthServiceConfig({ ...base, WORKSPHERE_AUTH_REFRESH_TOKENS: "1" });
  assert.equal(config.enableRefreshTokens, true);
  ticketKey.fill(0);
});

test("auth service rejects missing ticket key and invalid environment config", () => {
  assert.throws(() => resolveAuthServiceConfig({ ...base, WORKSPHERE_AUTH_TICKET_KEY: undefined }), /ticket key configuration is invalid/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, NODE_ENV: "staging" }), /Set NODE_ENV explicitly/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, NODE_ENV: "production", CORS_ORIGINS: undefined, CORS_ORIGIN: undefined }), /explicit CORS/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, WORKSPHERE_AUTH_TICKET_AUDIENCE: undefined }), /TICKET_AUDIENCE/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, WORKSPHERE_AUTH_ENVIRONMENT_ID: undefined }), /ENVIRONMENT_ID/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, WORKSPHERE_AUTH_EXPECTED_DATABASE: undefined }), /EXPECTED_DATABASE/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, WORKSPHERE_AUTH_TICKET_AUDIENCE: "worksphere:production:worksphere_local_test" }), /match the configured environment and database/);
  assert.throws(() => resolveAuthServiceConfig({
    ...base, NODE_ENV: "production", CORS_ORIGINS: "https://app.example",
    WORKSPHERE_AUTH_BIND_ADDRESS: "10.1.0.8", WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES: "203.0.113.8"
  }, { interfaces: { eth0: [{ address: "10.1.0.8", internal: false }] } }), /private IP address/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, NODE_ENV: "production", CORS_ORIGINS: "https://app.example", WORKSPHERE_AUTH_BIND_ADDRESS: "0.0.0.0", WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES: "10.1.0.4" }), /assigned private interface/);
  assert.throws(() => resolveAuthServiceConfig({ ...base, NODE_ENV: "production", CORS_ORIGINS: "https://app.example", WORKSPHERE_AUTH_BIND_ADDRESS: "10.1.0.8" }, { interfaces: { eth0: [{ address: "10.1.0.8", internal: false }] } }), /trusted IP address allowlist/);
});

test("gateway routes only auth path segment and validates a private service origin", () => {
  assert.equal(isAuthenticationPath("/api/v1/auth/login"), true);
  assert.equal(isAuthenticationPath("/api/v1/auth"), true);
  assert.equal(isAuthenticationPath("/api/v1/authentic"), false);
  assert.equal(isAuthenticationPath("/%zz"), false);
  assert.equal(validateAuthServiceOrigin(undefined, "development").origin, "http://127.0.0.1:4100");
  assert.throws(() => validateAuthServiceOrigin("https://auth.example/path", "production"), /exact HTTP service origin/);
  assert.throws(() => validateAuthServiceOrigin("http://auth.example", "development"), /loopback/);
  assert.throws(() => validateAuthServiceOrigin("http://auth.example", "production"), /HTTPS/);
  assert.equal(validateAuthServiceOrigin("https://auth.internal", "production").origin, "https://auth.internal");
});

test("production accepts HTTP only for loopback origins 127.0.0.1 and ::1", () => {
  assert.equal(validateAuthServiceOrigin("http://127.0.0.1:4100", "production").origin, "http://127.0.0.1:4100");
  assert.equal(validateAuthServiceOrigin("http://[::1]:4100", "production").origin, "http://[::1]:4100");
});

test("production rejects HTTP to non-loopback addresses", () => {
  assert.throws(() => validateAuthServiceOrigin("http://192.168.1.1:4100", "production"), /HTTPS/);
  assert.throws(() => validateAuthServiceOrigin("http://10.0.0.1:4100", "production"), /HTTPS/);
  assert.throws(() => validateAuthServiceOrigin("http://0.0.0.0:4100", "production"), /HTTPS/);
});

test("production rejects HTTP origins with credentials", () => {
  assert.throws(() => validateAuthServiceOrigin("http://user:pass@127.0.0.1:4100", "production"), /exact HTTP service origin/);
});

test("production rejects HTTP origins with paths", () => {
  assert.throws(() => validateAuthServiceOrigin("http://127.0.0.1:4100/path", "production"), /exact HTTP service origin/);
});

test("production rejects HTTP origins with query strings", () => {
  assert.throws(() => validateAuthServiceOrigin("http://127.0.0.1:4100?key=val", "production"), /exact HTTP service origin/);
});

test("production rejects HTTP origins with fragments", () => {
  assert.throws(() => validateAuthServiceOrigin("http://127.0.0.1:4100#fragment", "production"), /exact HTTP service origin/);
});

test("production HTTPS origins remain accepted", () => {
  assert.equal(validateAuthServiceOrigin("https://auth.internal:4100", "production").origin, "https://auth.internal:4100");
  assert.equal(validateAuthServiceOrigin("https://127.0.0.1:4100", "production").origin, "https://127.0.0.1:4100");
});

test("gateway proxies the auth path and preserves Origin, Cookie, and Set-Cookie on one public origin", async (t) => {
  let observed;
  const authServer = createServer((request, response) => {
    observed = {
      url: request.url,
      origin: request.headers.origin,
      cookie: request.headers.cookie,
      clientIp: request.headers["x-worksphere-client-ip"],
      forwardedFor: request.headers["x-forwarded-for"],
      nominatedSecret: request.headers["x-private-hop"]
    };
    response.writeHead(201, { "content-type": "application/json", "set-cookie": "worksphere_session_dev=opaque; Path=/; HttpOnly; SameSite=Lax" });
    response.end('{"ok":true}');
  });
  await new Promise((resolve, reject) => authServer.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => authServer.close((error) => error ? reject(error) : resolve())));
  const authOrigin = `http://127.0.0.1:${authServer.address().port}`;
  const gateway = createServer((request, response) => proxyAuthenticationRequest(request, response, authOrigin, { clientIp: "203.0.113.8" }));
  await new Promise((resolve, reject) => gateway.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => gateway.close((error) => error ? reject(error) : resolve())));

  const response = await new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1", port: gateway.address().port, path: "/api/v1/auth/login?source=web", method: "POST",
      headers: {
        Origin: "http://127.0.0.1:3100", Cookie: "worksphere_session_dev=opaque", "Content-Length": "2",
        Connection: "X-Private-Hop", "X-Private-Hop": "must-not-forward", "X-Forwarded-For": "attacker-value",
        "X-WorkSphere-Client-IP": "attacker-value"
      }
    }, (result) => {
      const chunks = [];
      result.on("data", (chunk) => chunks.push(chunk));
      result.on("end", () => resolve({ status: result.statusCode, headers: result.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end("{}");
  });
  assert.equal(response.status, 201);
  assert.deepEqual(observed, {
    url: "/api/v1/auth/login?source=web", origin: "http://127.0.0.1:3100",
    cookie: "worksphere_session_dev=opaque", clientIp: "203.0.113.8",
    forwardedFor: undefined, nominatedSecret: undefined
  });
  assert.equal(response.headers["set-cookie"][0], "worksphere_session_dev=opaque; Path=/; HttpOnly; SameSite=Lax");
  assert.equal(response.body, '{"ok":true}');
});

test("auth service rejects requests that do not arrive through its allowlisted gateway", async (t) => {
  const app = createAuthServiceApp({
    pool: { async query() { return { rows: [] }; } },
    nodeEnv: "development", corsOrigins: ["http://127.0.0.1:3100"],
    ticketKey: Buffer.alloc(32), ticketKeyId: "local-key", ticketAudience: "worksphere:dev-local:worksphere_local_test",
    trustedGatewayAddresses: ["127.0.0.1", "::1"]
  });
  const server = createServer(app);
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const url = `http://127.0.0.1:${server.address().port}/api/v1/auth/me`;
  const request = (headers, path = "/api/v1/auth/me") => new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = httpRequest({ hostname: parsed.hostname, port: parsed.port, path, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(await request({ "X-Forwarded-For": "203.0.113.99" }), 403);
  assert.equal(await request({ "X-WorkSphere-Client-IP": "203.0.113.8" }), 401);
  assert.equal(await request({}, "/_internal/health/ready"), 200);
});

test("internal auth readiness trusts only loopback or an exact configured gateway peer", () => {
  const trusted = new Set(["10.24.0.8"]);
  assert.equal(isTrustedAuthReadinessPeer("127.0.0.1", trusted), true);
  assert.equal(isTrustedAuthReadinessPeer("::ffff:10.24.0.8", trusted), true);
  assert.equal(isTrustedAuthReadinessPeer("10.24.0.9", trusted), false);
  assert.equal(isTrustedAuthReadinessPeer("not-an-ip", trusted), false);
});

test("gateway rejects unsupported methods and oversized bodies before forwarding", async (t) => {
  let upstreamHits = 0;
  const authServer = createServer((_request, response) => { upstreamHits++; response.end("unexpected"); });
  await new Promise((resolve, reject) => authServer.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => authServer.close((error) => error ? reject(error) : resolve())));
  const gateway = createServer((request, response) => proxyAuthenticationRequest(
    request, response, `http://127.0.0.1:${authServer.address().port}`,
    { clientIp: "127.0.0.1", maxBodyBytes: 2 }
  ));
  await new Promise((resolve, reject) => gateway.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => gateway.close((error) => error ? reject(error) : resolve())));
  const send = (method, body, { declaredLength = true } = {}) => new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1", port: gateway.address().port, path: "/api/v1/auth/login", method,
      headers: body && declaredLength ? { "Content-Length": String(Buffer.byteLength(body)) } : {}
    }, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
    request.on("error", reject);
    if (body && !declaredLength) request.write(body);
    request.end(declaredLength ? body : undefined);
  });
  assert.equal(await send("PUT", ""), 405);
  assert.equal(await send("POST", "123"), 413);
  assert.equal(await send("POST", "123", { declaredLength: false }), 413);
  assert.equal(upstreamHits, 0);
});

test("gateway reports upstream timeout generically and cancels upstream work when the client disconnects", async (t) => {
  let requestArrived;
  let responseClosed;
  let arrivals = 0;
  let closes = 0;
  const arrived = new Promise((resolve) => { requestArrived = resolve; });
  const closed = new Promise((resolve) => { responseClosed = resolve; });
  const authServer = createServer((_request, response) => {
    arrivals++;
    if (arrivals === 2) requestArrived();
    response.on("close", () => { closes++; if (closes === 2) responseClosed(); });
    setTimeout(() => { if (!response.destroyed) response.end("late"); }, 1000).unref();
  });
  await new Promise((resolve, reject) => authServer.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => authServer.close((error) => error ? reject(error) : resolve())));
  const authOrigin = `http://127.0.0.1:${authServer.address().port}`;
  const gateway = createServer((request, response) => proxyAuthenticationRequest(request, response, authOrigin, {
    clientIp: "127.0.0.1", timeoutMs: 40
  }));
  await new Promise((resolve, reject) => gateway.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
  t.after(() => new Promise((resolve, reject) => gateway.close((error) => error ? reject(error) : resolve())));
  const timeoutStatus = await new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port: gateway.address().port, path: "/api/v1/auth/me" }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    request.on("error", reject);
    request.end();
  });
  assert.equal(timeoutStatus, 502);

  const client = httpRequest({ hostname: "127.0.0.1", port: gateway.address().port, path: "/api/v1/auth/me" });
  client.on("error", () => {});
  client.end();
  await arrived;
  client.destroy();
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error("upstream was not cancelled")), 500))]);
});
