import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import express from "express";
import { accountRateLimitKey, createAuthHandlers, createAuthRouter } from "../../src/routes/auth.js";
import { createAuthenticationMiddleware } from "../../src/middleware/authenticate.js";
import { createOriginGuard, createRateLimiter, createStateChangingOriginGuard } from "../../src/auth/request-security.js";
import { createCorsMiddleware } from "../../src/config/cors.js";
import {
  createSessionToken, digestSessionToken, expiredSessionCookie, sessionCookie, sessionCookieName
} from "../../src/auth/sessions.js";

const token = "a".repeat(43);
const ticketKey = Buffer.alloc(32, 7);
const ticketKeyId = "test-key-1";
const ticketAudience = "worksphere:test:worksphere_local_test";
const user = { id: "11111111-1111-4111-8111-111111111111", email: "a@example.com", full_name: "A User", created_at: new Date("2026-01-01T00:00:00Z"), password_hash: "stored-hash" };

function response() {
  return {
    statusCode: null, body: undefined, headers: {}, ended: false,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    end() { this.ended = true; return this; },
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; }
  };
}

function transactionPool({ failSession = false, duplicate = false } = {}) {
  const calls = [];
  let committed = false;
  const client = {
    async query(sql, params = []) {
      const statement = String(sql).trim();
      calls.push({ statement, params });
      if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") {
        if (statement === "COMMIT") committed = true;
        return { rows: [] };
      }
      if (statement.includes("worksphere_auth.register_user")) {
        if (duplicate) throw Object.assign(new Error("duplicate"), { code: "23505" });
        if (failSession) throw new Error("session insert failed");
        return { rows: [{ ...user, expires_at: new Date("2026-01-08T00:00:00Z") }] };
      }
      if (statement.includes("worksphere_auth.create_login_session")) {
        if (failSession) throw new Error("session insert failed");
        return { rows: [{ expires_at: new Date("2026-01-08T00:00:00Z") }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  return {
    calls,
    get committed() { return committed; },
    async connect() { return client; },
    async query() { throw new Error("unexpected pool query"); }
  };
}

test("registration commits user and session before setting a safe cookie", async () => {
  const pool = transactionPool();
  const handlers = createAuthHandlers({
    pool, nodeEnv: "production", hashPasswordFn: async () => "hash-value",
    createTokenFn: () => token, ticketKey, ticketKeyId, ticketAudience
  });
  const res = response();
  res.setHeader = function (key, value) {
    if (key.toLowerCase() === "set-cookie") assert.equal(pool.committed, true, "cookie is set after COMMIT");
    this.headers[key.toLowerCase()] = value;
  };
  await handlers.register({ body: { name: " A User ", email: " A@Example.com ", password: "passphrase" } }, res);

  assert.equal(res.statusCode, 201);
  assert.deepEqual(pool.calls.map(({ statement }) => statement), [
    "BEGIN",
    "SELECT * FROM worksphere_auth.register_user($1, $2, $3, $4)",
    "COMMIT"
  ]);
  assert.equal(pool.calls[1].params[0], "a@example.com");
  assert.equal(pool.calls[1].params[1], "hash-value");
  assert.deepEqual(pool.calls[1].params[3], digestSessionToken(token));
  assert.equal(pool.calls[1].params.length, 4);
  assert.match(res.headers["set-cookie"], /Expires=Thu, 08 Jan 2026 00:00:00 GMT/);
  assert.equal(res.headers["set-cookie"].startsWith("__Host-worksphere_session="), true);
  assert.match(res.headers["set-cookie"], /; HttpOnly/);
  assert.match(res.headers["set-cookie"], /; SameSite=Lax/);
  assert.match(res.headers["set-cookie"], /; Secure/);
  assert.match(res.headers["set-cookie"], /; Path=\//);
  assert.deepEqual(res.body, { user: { id: user.id, email: user.email, fullName: user.full_name, createdAt: user.created_at } });
  assert.equal(JSON.stringify(res.body).includes("hash-value"), false);
  assert.equal(JSON.stringify(res.body).includes(token), false);
});

test("duplicate registration is generic and session insertion failure rolls back without a cookie", async (t) => {
  for (const scenario of [{ duplicate: true, expected: 409 }, { failSession: true, expected: 503 }]) {
    const pool = transactionPool(scenario);
    const handlers = createAuthHandlers({ pool, nodeEnv: "test", hashPasswordFn: async () => "hash", createTokenFn: () => token, ticketKey, ticketKeyId, ticketAudience });
    const res = response();
    await handlers.register({ body: { name: "A User", email: "a@example.com", password: "password" } }, res);
    assert.equal(res.statusCode, scenario.expected);
    assert.equal(res.headers["set-cookie"], undefined);
    assert.ok(pool.calls.some(({ statement }) => statement === "ROLLBACK"));
    assert.equal(JSON.stringify(res.body).includes("duplicate"), false);
  }
});

test("login stores only a fresh token digest and returns generic credential failures", async () => {
  const calls = [];
  const pool = transactionPool();
  pool.query = async (sql, params) => {
    calls.push({ sql: String(sql), params });
    return { rows: [user] };
  };
  const handlers = createAuthHandlers({
    pool, nodeEnv: "test", hashPasswordFn: async () => "hash", verifyPasswordFn: async (_password, hash) => hash === "stored-hash",
    createTokenFn: () => token, ticketKey, ticketKeyId, ticketAudience
  });
  const ok = response();
  ok.setHeader = function (key, value) {
    if (key.toLowerCase() === "set-cookie") assert.equal(pool.committed, true, "login cookie follows the transaction commit");
    this.headers[key.toLowerCase()] = value;
  };
  await handlers.login({ body: { email: "A@Example.com", password: "correct" } }, ok);
  assert.equal(ok.statusCode, 200);
  assert.match(ok.headers["set-cookie"], /Expires=Thu, 08 Jan 2026 00:00:00 GMT/);
  const sessionInsert = pool.calls.find(({ statement }) => statement.includes("worksphere_auth.create_login_session_ticket"));
  assert.deepEqual(sessionInsert.params[1], digestSessionToken(token));
  assert.equal(sessionInsert.params.length, 7);
  assert.equal(sessionInsert.params[2], ticketAudience);
  assert.equal(sessionInsert.params[5], ticketKeyId);
  assert.equal(sessionInsert.params[6].length, 32);
  assert.match(sessionInsert.params[4], /^[a-f0-9]{64}$/);
  assert.equal(Number.isInteger(sessionInsert.params[3]), true);
  assert.equal(JSON.stringify(ok.body).includes(token), false);
  assert.equal(JSON.stringify(ok.body).includes("password_hash"), false);

  for (const returnedUser of [null, user]) {
    const failurePool = transactionPool();
    failurePool.query = async () => ({ rows: returnedUser ? [returnedUser] : [] });
    const failedHandlers = createAuthHandlers({
      pool: failurePool,
      nodeEnv: "test",
      verifyPasswordFn: async () => false,
      ticketKey, ticketKeyId, ticketAudience,
      createTokenFn: () => token
    });
    const failed = response();
    await failedHandlers.login({ body: { email: "a@example.com", password: "wrong" } }, failed);
    assert.equal(failed.statusCode, 401);
    assert.deepEqual(failed.body, { error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
    assert.equal(failed.headers["set-cookie"], undefined);
  }
  assert.equal(calls[0].sql, "SELECT * FROM worksphere_auth.lookup_user_for_login($1)");
  assert.deepEqual(calls[0].params, ["a@example.com"]);
});

test("unknown-account login performs dummy-hash verification and returns the generic error", async () => {
  let attemptedHash;
  const pool = { async query() { return { rows: [] }; } };
  const handlers = createAuthHandlers({
    pool, nodeEnv: "test",
    verifyPasswordFn: async (_password, hash) => { attemptedHash = hash; return false; }
  });
  const res = response();
  await handlers.login({ body: { email: "missing@example.com", password: "some password" } }, res);
  assert.match(attemptedHash, /^scrypt\$v1\$N=32768,r=8,p=1,keylen=64\$/);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
});

test("login failure diagnostics report only a fixed stage and allowlisted error metadata", async () => {
  const logs = [];
  const secretLikeErrorText = "sensitive-password-and-session-token-marker";
  const pool = {
    async query() {
      throw Object.assign(new Error(secretLikeErrorText), { code: "28000" });
    }
  };
  const handlers = createAuthHandlers({
    pool,
    nodeEnv: "test",
    diagnosticLogger: { warn: (...args) => logs.push(args) }
  });
  const res = response();
  await handlers.login({ body: { email: "a@example.com", password: "must-not-be-logged" } }, res);

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } });
  assert.deepEqual(logs, [["WorkSphere login operation failed", {
    diagnosticId: "WORKSPHERE_LOGIN_FAILURE",
    stage: "user_lookup",
    errorName: "Error",
    postgresCode: "28000"
  }]]);
  assert.doesNotMatch(JSON.stringify(logs), /sensitive-password-and-session-token-marker|must-not-be-logged|a@example\.com/);
});

test("authentication identity comes only from an active, unexpired database session", async () => {
  let captured;
  const middleware = createAuthenticationMiddleware({
    cookieName: "worksphere_session_dev",
    pool: { async query(sql, params) {
      captured = { sql: String(sql), params };
      return { rows: [{ session_id: "session-from-db", user_id: "trusted-user", email: "safe@example.com", full_name: "Safe", created_at: user.created_at }] };
    } }
  });
  const req = { headers: { cookie: `worksphere_session_dev=${token}`, "x-user-id": "forged-user" }, body: { userId: "forged-user" }, query: { userId: "forged-user" } };
  const res = response();
  let proceeded = false;
  await middleware(req, res, () => { proceeded = true; });
  assert.equal(proceeded, true);
  assert.equal(req.auth.userId, "trusted-user");
  assert.equal(req.auth.sessionId, "session-from-db");
  assert.equal(req.auth.sessionTokenHash, digestSessionToken(token).toString("hex"));
  assert.equal(req.user.password_hash, undefined);
  assert.deepEqual(captured.params[0], digestSessionToken(token));
  assert.equal(captured.sql, "SELECT * FROM worksphere_auth.authenticate_session($1)");

  for (const inactiveSession of [
    { revokedAt: null, expiresAt: new Date(0) },
    { revokedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) }
  ]) {
    let inactiveQuery;
    const inactive = createAuthenticationMiddleware({ cookieName: "worksphere_session_dev", pool: { async query(sql) {
      inactiveQuery = String(sql);
      const isActive = inactiveSession.revokedAt === null && inactiveSession.expiresAt > new Date();
      return { rows: isActive ? [{ session_id: "bad", user_id: "bad" }] : [] };
    } } });
    const rejected = response();
    await inactive({ headers: { cookie: `worksphere_session_dev=${token}` } }, rejected, () => assert.fail("inactive session must not authenticate"));
    assert.equal(rejected.statusCode, 401);
    assert.equal(inactiveQuery, "SELECT * FROM worksphere_auth.authenticate_session($1)");
  }
});

test("logout is idempotent, revokes by digest, and expires the matching cookie", async () => {
  const calls = [];
  const pool = { async query(sql, params) { calls.push({ sql: String(sql), params }); return { rowCount: 0, rows: [] }; } };
  const handlers = createAuthHandlers({ pool, nodeEnv: "development", ticketKey, ticketKeyId, ticketAudience });
  for (let i = 0; i < 2; i++) {
    const res = response();
    await handlers.logout({ headers: { cookie: `worksphere_session_dev=${token}` } }, res);
    assert.equal(res.statusCode, 204);
    assert.equal(res.headers["set-cookie"], expiredSessionCookie("development"));
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].params, [digestSessionToken(token)]);
  assert.equal(calls[0].sql, "SELECT worksphere_auth.revoke_session($1)");
  assert.deepEqual(calls[0].params, [digestSessionToken(token)]);
});

test("logout does not cancel a request that already passed request-start authentication", async () => {
  let revoked = false;
  const pool = {
    async query(sql) {
      if (String(sql).includes("authenticate_session")) {
        return { rows: revoked ? [] : [{ session_id: "s1", user_id: "u1", email: "a@example.com", full_name: "A", created_at: user.created_at }] };
      }
      revoked = true;
      return { rowCount: 1, rows: [] };
    }
  };
  const handlers = createAuthHandlers({ pool, nodeEnv: "test", ticketKey, ticketKeyId, ticketAudience });
  const request = { headers: { cookie: `__Host-worksphere_session=${token}` } };
  let alreadyAuthorized = false;
  await handlers.authentication(request, response(), () => { alreadyAuthorized = true; });
  assert.equal(alreadyAuthorized, true);

  const logoutResponse = response();
  await handlers.logout(request, logoutResponse);
  assert.equal(revoked, true);
  assert.equal(alreadyAuthorized, true, "logout cannot retract next() from an in-flight request");
  assert.equal(logoutResponse.statusCode, 204);
});

test("cookie names and flags are environment-specific and host-prefixed in production", () => {
  assert.equal(sessionCookieName("production"), "__Host-worksphere_session");
  assert.equal(sessionCookieName("development"), "worksphere_session_dev");
  const expiry = new Date("2026-01-08T00:00:00Z");
  const prod = sessionCookie(token, "production", expiry);
  assert.match(prod, /; HttpOnly/);
  assert.match(prod, /; Secure/);
  assert.match(prod, /; SameSite=Lax/);
  assert.match(prod, /; Path=\//);
  assert.doesNotMatch(prod, /Domain=/i);
  assert.doesNotMatch(sessionCookie(token, "development", expiry), /; Secure/);
  assert.equal(sessionCookieName("test"), "__Host-worksphere_session");
  assert.match(sessionCookie(token, "test", expiry), /; Secure/);
  assert.throws(() => sessionCookie(token, "production"), /expiry is required/);
  assert.match(expiredSessionCookie("test"), /; Secure/);
  assert.throws(() => sessionCookieName("staging"), /NODE_ENV explicitly/);
});

test("session token generation is random and stores a fixed-length SHA-256 digest", () => {
  const first = createSessionToken();
  const second = createSessionToken();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
  assert.equal(digestSessionToken(first).length, 32);
});

test("Origin guard rejects missing and unlisted origins", () => {
  const guard = createOriginGuard(["https://app.example"]);
  for (const origin of [undefined, "https://evil.example"]) {
    const res = response();
    guard({ headers: { origin } }, res, () => assert.fail("origin should be rejected"));
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error.code, "ORIGIN_REJECTED");
  }
  let proceeded = false;
  guard({ headers: { origin: "https://app.example" } }, response(), () => { proceeded = true; });
  assert.equal(proceeded, true);
});

test("state-changing origin guard leaves GET/HEAD/OPTIONS unaffected and protects mutations", () => {
  const guard = createStateChangingOriginGuard(["https://app.example"]);
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    let proceeded = false;
    guard({ method, headers: {} }, response(), () => { proceeded = true; });
    assert.equal(proceeded, true, `${method} bypasses origin guard`);
  }
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    const missing = response();
    guard({ method, headers: {} }, missing, () => assert.fail(`${method} without Origin must be rejected`));
    assert.equal(missing.statusCode, 403);
    assert.equal(missing.body.error.code, "ORIGIN_REJECTED");

    const disallowed = response();
    guard({ method, headers: { origin: "https://evil.example" } }, disallowed, () => assert.fail(`${method} with disallowed Origin must be rejected`));
    assert.equal(disallowed.statusCode, 403);
    assert.equal(disallowed.body.error.code, "ORIGIN_REJECTED");

    let allowed = false;
    guard({ method, headers: { origin: "https://app.example" } }, response(), () => { allowed = true; });
    assert.equal(allowed, true, `${method} with allowed Origin succeeds`);
  }
});

test("rate limiter enforces a per-IP request cap", () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => 100 });
  let proceeded = 0;
  limiter({ ip: "127.0.0.1" }, response(), () => proceeded++);
  const rejected = response();
  limiter({ ip: "127.0.0.1" }, rejected, () => proceeded++);
  assert.equal(proceeded, 1);
  assert.equal(rejected.statusCode, 429);
  assert.equal(rejected.body.error.code, "TOO_MANY_REQUESTS");
  assert.equal(rejected.headers["retry-after"], "60");
});

test("rate limiter evicts least-recently-used keys instead of blocking all new IPs", () => {
  let timestamp = 100;
  const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => timestamp, maxKeys: 2 });
  for (const ip of ["ip-a", "ip-b", "ip-c"]) {
    let proceeded = false;
    limiter({ ip }, response(), () => { proceeded = true; });
    assert.equal(proceeded, true, "new clients must not be globally denied when the key cap is reached");
  }
  timestamp += 60_001;
  let proceeded = false;
  limiter({ ip: "ip-d" }, response(), () => { proceeded = true; });
  assert.equal(proceeded, true);
});

test("combined client and account limits avoid cross-client account lockout and resist multi-account abuse", () => {
  const byClient = createRateLimiter({ limit: 2, windowMs: 60_000, now: () => 1 });
  const byAccountAndClient = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => 1, keyGenerator: accountRateLimitKey });
  const invoke = (clientIp, email) => {
    const res = response();
    let proceeded = false;
    const req = { rateLimitIp: clientIp, ip: "127.0.0.1", headers: { "x-forwarded-for": "attacker-controlled" }, body: { email } };
    byClient(req, res, () => byAccountAndClient(req, res, () => { proceeded = true; }));
    return { proceeded, statusCode: res.statusCode };
  };
  assert.deepEqual(invoke("203.0.113.10", "alice@example.test"), { proceeded: true, statusCode: null });
  assert.deepEqual(invoke("203.0.113.10", "alice@example.test"), { proceeded: false, statusCode: 429 }, "same trusted client/account is limited");
  assert.deepEqual(invoke("203.0.113.11", "alice@example.test"), { proceeded: true, statusCode: null }, "one client cannot consume another client's account bucket");
  assert.deepEqual(invoke("203.0.113.11", "bob@example.test"), { proceeded: true, statusCode: null });
  assert.deepEqual(invoke("203.0.113.11", "carol@example.test"), { proceeded: false, statusCode: 429 }, "the trusted-client cap limits attempts spread across multiple accounts");
  assert.notEqual(
    accountRateLimitKey({ rateLimitIp: "203.0.113.10", body: { email: "alice@example.test" } }),
    accountRateLimitKey({ rateLimitIp: "203.0.113.11", body: { email: "alice@example.test" } })
  );
  assert.notEqual(accountRateLimitKey({ body: { email: "alice@example.test" } }), "alice@example.test");
});

test("auth router exposes only the requested authentication endpoints", () => {
  const router = createAuthRouter({ pool: {}, nodeEnv: "test", corsOrigins: ["http://127.0.0.1:3100"], ticketKey, ticketKeyId, ticketAudience });
  assert.deepEqual(router.stack.filter((layer) => layer.route).map((layer) => `${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`), [
    "POST /register", "POST /login", "POST /logout", "GET /me"
  ]);
  for (const layer of router.stack.filter((entry) => entry.route && ["register", "login", "logout"].includes(entry.route.path.slice(1)))) {
    assert.equal(layer.route.stack[0].handle.name, "requireAllowedOrigin");
    assert.equal(layer.route.stack.slice(1, -1).every((entry) => entry.handle.name === "rateLimit"), true);
  }
  const register = router.stack.find((entry) => entry.route?.path === "/register");
  const login = router.stack.find((entry) => entry.route?.path === "/login");
  assert.equal(register.route.stack.length, 4, "registration has Origin, client, and account-client limits");
  assert.equal(login.route.stack.length, 4, "login has Origin, client, and account-client limits");
});

test("mounted auth router rejects missing Origins and protects /me", async (t) => {
  let dbCalls = 0;
  const router = createAuthRouter({
    pool: { async query() { dbCalls++; return { rows: [] }; } },
    nodeEnv: "test",
    corsOrigins: ["http://127.0.0.1:3100"], ticketKey, ticketKeyId, ticketAudience
  });
  const app = express();
  app.use(createCorsMiddleware(["http://127.0.0.1:3100"]));
  app.use(express.json());
  app.use("/api/v1/auth", router);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/auth`;

  for (const [method, path] of [["POST", "/register"], ["POST", "/login"], ["POST", "/logout"]]) {
    const result = await request(baseUrl + path, method);
    assert.equal(result.statusCode, 403, `${method} ${path} rejects missing Origin`);
  }
  const me = await request(baseUrl + "/me", "GET", "http://127.0.0.1:3100");
  assert.equal(me.statusCode, 401);
  assert.equal(me.headers["access-control-allow-credentials"], "true");
  assert.equal(dbCalls, 0);
});

function request(url, method, origin) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const headers = {};
    if (origin) headers.Origin = origin;
    const req = httpRequest({ hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, method, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res));
    });
    req.on("error", reject);
    req.end();
  });
}
