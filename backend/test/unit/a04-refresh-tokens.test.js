import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthHandlers, createAuthRouter } from "../../src/routes/auth.js";
import { createAuthServiceApp } from "../../src/auth-service/app.js";
import { resolveAuthServiceConfig } from "../../src/auth-service/config.js";
import { proxyAuthenticationRequest } from "../../src/gateway/auth-proxy.js";
import {
  createRefreshToken,
  digestSessionToken,
  expiredRefreshCookie,
  expiredSessionCookie,
  readRefreshCookie,
  refreshCookie,
  refreshCookieName
} from "../../src/auth/sessions.js";
import { unwrapMigrationTransaction } from "../../src/db/migration-runner.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const migration0009Path = path.resolve(here, "../../../database/migrations/0009_session_refresh_tokens.sql");
const migration0012Path = path.resolve(here, "../../../database/migrations/0012_refresh_token_lock_time_correction.sql");

const userRow = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "refresh@example.test",
  full_name: "Refresh User",
  created_at: new Date("2026-12-01T00:00:00Z"),
  password_hash: "stored-hash"
};
const ticketKey = Buffer.alloc(32, 9);
const ticketKeyId = "refresh-key-1";
const ticketAudience = "worksphere:test:worksphere_local_test";

function extractFunctionContract(sql, name) {
  const declarationPattern = new RegExp(
    `\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+worksphere_auth\\.${name}\\s*\\(`,
    "gi"
  );
  const declarations = [...sql.matchAll(declarationPattern)];
  assert.equal(declarations.length, 1, `${name} must have exactly one function declaration`);

  const openParen = sql.indexOf("(", declarations[0].index);
  let depth = 0;
  let inSingleQuotedString = false;
  let closeParen = -1;
  for (let index = openParen; index < sql.length; index++) {
    const character = sql[index];
    if (character === "'") {
      if (inSingleQuotedString && sql[index + 1] === "'") {
        index++;
      } else {
        inSingleQuotedString = !inSingleQuotedString;
      }
    } else if (!inSingleQuotedString && character === "(") {
      depth++;
    } else if (!inSingleQuotedString && character === ")") {
      depth--;
      if (depth === 0) {
        closeParen = index;
        break;
      }
    }
  }
  assert.ok(closeParen > openParen, `${name} argument list must be balanced`);

  const afterArguments = sql.slice(closeParen + 1);
  const returnsMatch = /\bRETURNS\b/i.exec(afterArguments);
  assert.ok(returnsMatch, `${name} must declare a return type`);
  const returnStart = closeParen + 1 + returnsMatch.index + returnsMatch[0].length;
  const languageMatch = /\bLANGUAGE\b/i.exec(sql.slice(returnStart));
  assert.ok(languageMatch, `${name} return declaration must precede LANGUAGE`);

  const normalize = (value) => value.replace(/\s+/g, " ").trim().toLowerCase();
  return {
    arguments: normalize(sql.slice(openParen + 1, closeParen)),
    returns: normalize(sql.slice(returnStart, returnStart + languageMatch.index))
  };
}

function mockResponse() {
  return {
    statusCode: null,
    body: undefined,
    headers: {},
    ended: false,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    end() { this.ended = true; return this; },
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; }
  };
}

test("migration 0009 defines session_refresh_tokens with FORCE RLS and authn-only definer functions", async () => {
  const sql = (await readFile(migration0009Path, "utf8")).replace(/\r\n/g, "\n");
  assert.doesNotThrow(() => unwrapMigrationTransaction(sql));
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(sql, /\n\s*COMMIT\s*;\s*$/i);
  assert.doesNotMatch(sql, /DROP\s+(TABLE|SCHEMA|ROLE)/i);
  assert.match(sql, /CREATE TABLE public\.session_refresh_tokens\b/i);
  assert.match(sql, /ALTER TABLE public\.session_refresh_tokens ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.session_refresh_tokens FORCE ROW LEVEL SECURITY/i);
  assert.match(sql, /CREATE POLICY ws_internal_owner_access ON public\.session_refresh_tokens\s+TO worksphere_migrator/i);
  assert.match(sql, /REVOKE ALL PRIVILEGES ON TABLE public\.session_refresh_tokens[\s\S]*FROM PUBLIC, worksphere_app, worksphere_authn/i);

  for (const fn of [
    "issue_refresh_token(bytea, bytea, interval)",
    "rotate_refresh_token(bytea, bytea, bytea, interval)",
    "revoke_refresh_token_family(bytea)",
    "revoke_session(bytea)"
  ]) {
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION worksphere_auth\\.${fn.replace(/[()]/g, "\\$&")}[\\s\\S]{0,60}TO worksphere_authn`, "i"));
    assert.doesNotMatch(sql, new RegExp(`GRANT EXECUTE ON FUNCTION worksphere_auth\\.${fn.replace(/[()]/g, "\\$&")}[\\s\\S]{0,120}TO worksphere_app`, "i"));
  }
  assert.match(sql, /SET row_security = on/i);
  assert.match(sql, /SET search_path = pg_catalog, public, worksphere_auth, pg_temp/i);
  assert.match(sql, /FOR UPDATE/i);
  assert.match(sql, /'reuse_detected'::text/);
});

test("migration 0012 captures refresh timestamps after locks and preserves function security", async () => {
  const sql = (await readFile(migration0012Path, "utf8")).replace(/\r\n/g, "\n");
  const originalSql = (await readFile(migration0009Path, "utf8")).replace(/\r\n/g, "\n");
  assert.doesNotThrow(() => unwrapMigrationTransaction(sql));
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(sql, /\n\s*COMMIT\s*;\s*$/i);
  assert.doesNotMatch(sql, /ALTER TABLE|DROP\s+(TABLE|SCHEMA|ROLE|FUNCTION)/i);

  const functionNames = [
    "issue_refresh_token",
    "rotate_refresh_token",
    "revoke_refresh_token_family",
    "revoke_session"
  ];
  const sections = new Map();
  for (let index = 0; index < functionNames.length; index++) {
    const name = functionNames[index];
    assert.deepEqual(
      extractFunctionContract(sql, name),
      extractFunctionContract(originalSql, name),
      `${name} argument signature and return type must match migration 0009`
    );
    const start = sql.indexOf(`CREATE OR REPLACE FUNCTION worksphere_auth.${name}(`);
    const nextStart = index + 1 < functionNames.length
      ? sql.indexOf(`CREATE OR REPLACE FUNCTION worksphere_auth.${functionNames[index + 1]}(`, start)
      : sql.indexOf("ALTER FUNCTION worksphere_auth.issue_refresh_token", start);
    assert.ok(start >= 0 && nextStart > start, `${name} must be replaced exactly once`);
    const section = sql.slice(start, nextStart);
    sections.set(name, section);
    assert.match(section, /LANGUAGE plpgsql SECURITY DEFINER/i);
    assert.match(section, /SET search_path = pg_catalog, public, worksphere_auth, pg_temp/i);
    assert.match(section, /SET row_security = on/i);
    assert.doesNotMatch(section, /now_ts\s+timestamptz\s*:=\s*pg_catalog\.(?:statement_timestamp|now|transaction_timestamp)\s*\(/i);
  }

  const issue = sections.get("issue_refresh_token");
  const issueAdvisoryLock = issue.indexOf("pg_advisory_xact_lock");
  const issueRowLock = issue.indexOf("FOR UPDATE;");
  const issueClock = issue.indexOf("now_ts := pg_catalog.clock_timestamp()");
  const issueExpiryCheck = issue.indexOf("active_session.expires_at <= now_ts");
  assert.ok(issueAdvisoryLock < issueRowLock && issueRowLock < issueClock && issueClock < issueExpiryCheck);
  assert.equal((issue.match(/now_ts := pg_catalog\.clock_timestamp\(\)/g) ?? []).length, 1);

  const rotate = sections.get("rotate_refresh_token");
  const rotateFamilyLock = rotate.indexOf("'worksphere_refresh_family:'");
  const rotateTokenLock = rotate.indexOf("ORDER BY srt.id ASC\n  FOR UPDATE;");
  const rotateSessionLock = rotate.indexOf("ORDER BY sess.id ASC\n    FOR UPDATE;");
  assert.ok(rotateFamilyLock < rotateTokenLock);
  assert.ok(rotateSessionLock > rotateTokenLock);
  assert.ok((rotate.match(/now_ts := pg_catalog\.clock_timestamp\(\)/g) ?? []).length >= 4);
  assert.ok(rotate.indexOf("now_ts := pg_catalog.clock_timestamp()", rotateSessionLock) > rotateSessionLock);
  assert.match(rotate, /IF target_row\.expires_at <= now_ts THEN[\s\S]*?RETURN QUERY SELECT\s+'expired'::text/i);
  assert.match(rotate, /IF current_session\.id IS NULL OR current_session\.revoked_at IS NOT NULL THEN/i);

  const revokeFamily = sections.get("revoke_refresh_token_family");
  const familyAdvisoryLock = revokeFamily.indexOf("'worksphere_refresh_family:'");
  const familyTokenLock = revokeFamily.indexOf("ORDER BY srt.id ASC\n  FOR UPDATE;");
  const familySessionLock = revokeFamily.indexOf("ORDER BY sess.id ASC\n  FOR UPDATE;");
  const familyClock = revokeFamily.indexOf("now_ts := pg_catalog.clock_timestamp()");
  const familyTokenUpdate = revokeFamily.indexOf("UPDATE public.session_refresh_tokens");
  const familySessionUpdate = revokeFamily.indexOf("UPDATE public.user_sessions");
  assert.equal((revokeFamily.match(/now_ts := pg_catalog\.clock_timestamp\(\)/g) ?? []).length, 1);
  assert.ok(familyAdvisoryLock < familyTokenLock);
  assert.ok(familyTokenLock < familySessionLock && familySessionLock < familyClock);
  assert.ok(familyClock < familyTokenUpdate && familyTokenUpdate < familySessionUpdate);

  const revokeSession = sections.get("revoke_session");
  const sessionAdvisoryLock = revokeSession.indexOf("'worksphere_session:'");
  const familyDiscovery = revokeSession.indexOf("FROM public.session_refresh_tokens AS srt");
  const sessionFamilyLock = revokeSession.indexOf("'worksphere_refresh_family:'");
  const sessionTokenLock = revokeSession.indexOf("ORDER BY srt.id ASC\n    FOR UPDATE;");
  const sessionRowsLock = revokeSession.indexOf("ORDER BY sess.id ASC\n    FOR UPDATE;");
  const sessionClock = revokeSession.indexOf("now_ts := pg_catalog.clock_timestamp()");
  const sessionTokenUpdate = revokeSession.indexOf("UPDATE public.session_refresh_tokens");
  assert.equal((revokeSession.match(/now_ts := pg_catalog\.clock_timestamp\(\)/g) ?? []).length, 2);
  assert.ok(sessionAdvisoryLock < familyDiscovery);
  assert.ok(familyDiscovery < sessionFamilyLock && sessionFamilyLock < sessionTokenLock);
  assert.ok(sessionTokenLock < sessionRowsLock && sessionRowsLock < sessionClock);
  assert.ok(sessionClock < sessionTokenUpdate);
  const standaloneLock = revokeSession.indexOf("WHERE sess.id = target_session_id\n  FOR UPDATE;");
  const standaloneClock = revokeSession.indexOf("now_ts := pg_catalog.clock_timestamp()", sessionClock + 1);
  const standaloneUpdate = revokeSession.indexOf("UPDATE public.user_sessions", standaloneClock);
  assert.ok(standaloneLock < standaloneClock && standaloneClock < standaloneUpdate);

  for (const name of functionNames) {
    const signature = {
      issue_refresh_token: "issue_refresh_token(bytea, bytea, interval)",
      rotate_refresh_token: "rotate_refresh_token(bytea, bytea, bytea, interval)",
      revoke_refresh_token_family: "revoke_refresh_token_family(bytea)",
      revoke_session: "revoke_session(bytea)"
    }[name];
    assert.match(sql, new RegExp(`ALTER FUNCTION worksphere_auth\\.${signature.replace(/[()]/g, "\\$&")} OWNER TO worksphere_migrator`, "i"));
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION worksphere_auth\\.${signature.replace(/[()]/g, "\\$&")}\\s+FROM PUBLIC, worksphere_app, worksphere_authn`, "i"));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION worksphere_auth\\.${signature.replace(/[()]/g, "\\$&")}\\s+TO worksphere_authn`, "i"));
  }
  assert.doesNotMatch(sql, /GRANT EXECUTE ON FUNCTION[\s\S]{0,160}TO worksphere_app/i);
  assert.match(sql, /COALESCE\(srt\.revoked_at, now_ts\)/i);
  assert.match(sql, /COALESCE\(sess\.revoked_at, now_ts\)/i);
  assert.match(sql, /AND srt\.revoked_at IS NULL/i);
  assert.match(sql, /AND sess\.revoked_at IS NULL/i);
  const executeGrants = [...sql.matchAll(/GRANT EXECUTE ON FUNCTION worksphere_auth\.[^;]+\s+TO\s+([^;]+);/gi)];
  assert.equal(executeGrants.length, functionNames.length);
  assert.ok(executeGrants.every(([, grantees]) => grantees.trim() === "worksphere_authn"));
});

test("refresh cookie naming, entropy format, and RFC 6265bis __Host- flags are enforced", () => {
  assert.equal(refreshCookieName("production"), "__Host-worksphere_refresh");
  assert.equal(refreshCookieName("test"), "__Host-worksphere_refresh");
  assert.equal(refreshCookieName("development"), "worksphere_refresh_dev");

  const token = createRefreshToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(digestSessionToken(token).length, 32);

  const prodCookie = refreshCookie(token, "production", new Date("2026-12-31T00:00:00Z"));
  assert.match(prodCookie, /^__Host-worksphere_refresh=/);
  assert.match(prodCookie, /; Path=\//);
  assert.match(prodCookie, /; HttpOnly/);
  assert.match(prodCookie, /; SameSite=Lax/);
  assert.match(prodCookie, /; Secure/);
  assert.doesNotMatch(prodCookie, /Domain=/i);

  assert.equal(readRefreshCookie({ headers: { cookie: `__Host-worksphere_refresh=${token}` } }, "production"), token);
  assert.equal(readRefreshCookie({ headers: { cookie: `__Host-worksphere_refresh=bad` } }, "production"), null);
  assert.match(expiredRefreshCookie("production"), /Max-Age=0/);
});

test("register and login issue access and refresh cookies inside the transaction before COMMIT", async () => {
  const sessionToken = "s".repeat(43);
  const refreshToken = "r".repeat(43);
  const calls = [];
  let committed = false;

  const pool = {
    async connect() {
      return {
        async query(sql, params = []) {
          const statement = String(sql).trim();
          calls.push({ statement, params });
          if (statement === "BEGIN") return { rows: [] };
          if (statement === "COMMIT") { committed = true; return { rows: [] }; }
          if (statement === "ROLLBACK") return { rows: [] };
          if (statement.includes("worksphere_auth.register_user")) {
            return { rows: [{ ...userRow, expires_at: new Date("2026-12-11T00:00:00Z") }] };
          }
          if (statement.includes("worksphere_auth.create_login_session_ticket")) {
            return { rows: [{ expires_at: new Date("2026-12-11T00:00:00Z") }] };
          }
          if (statement.includes("worksphere_auth.issue_refresh_token")) {
            return { rows: [{ family_id: "fam-1", refresh_expires_at: new Date("2027-01-03T00:00:00Z") }] };
          }
          return { rows: [] };
        },
        release() {}
      };
    },
    async query() {
      return { rows: [userRow] };
    }
  };

  const handlers = createAuthHandlers({
    pool,
    nodeEnv: "production",
    enableRefreshTokens: true,
    hashPasswordFn: async () => "hash-val",
    verifyPasswordFn: async () => true,
    createTokenFn: () => sessionToken,
    createRefreshTokenFn: () => refreshToken,
    ticketKey,
    ticketKeyId,
    ticketAudience
  });

  const regRes = mockResponse();
  regRes.setHeader = function (k, v) {
    if (k.toLowerCase() === "set-cookie") assert.equal(committed, true, "cookies must only follow COMMIT");
    this.headers[k.toLowerCase()] = v;
  };
  await handlers.register({ body: { name: "Refresh User", email: "refresh@example.test", password: "strong-password" } }, regRes);
  assert.equal(regRes.statusCode, 201);
  assert.equal(Array.isArray(regRes.headers["set-cookie"]), true);
  assert.equal(regRes.headers["set-cookie"].length, 2);
  assert.ok(regRes.headers["set-cookie"][0].startsWith(`__Host-worksphere_session=${sessionToken}`));
  assert.ok(regRes.headers["set-cookie"][1].startsWith(`__Host-worksphere_refresh=${refreshToken}`));

  committed = false;
  const loginRes = mockResponse();
  loginRes.setHeader = function (k, v) {
    if (k.toLowerCase() === "set-cookie") assert.equal(committed, true, "cookies must only follow COMMIT");
    this.headers[k.toLowerCase()] = v;
  };
  await handlers.login({ body: { email: "refresh@example.test", password: "strong-password" } }, loginRes);
  assert.equal(loginRes.statusCode, 200);
  assert.equal(loginRes.headers["set-cookie"].length, 2);
  assert.ok(calls.some((c) => c.statement.includes("worksphere_auth.issue_refresh_token")));
});

test("refresh rotates tokens atomically, commits reuse revocation on replay, and clears cookies", async () => {
  const refreshToken1 = "a".repeat(43);
  const refreshToken2 = "b".repeat(43);
  const sessionToken2 = "c".repeat(43);
  const nextRefreshTokens = [refreshToken2, "d".repeat(43), "f".repeat(43)];
  const nextSessionTokens = [sessionToken2, "e".repeat(43), "g".repeat(43)];

  // Deterministic in-memory state modeling SQL rotate_refresh_token + COMMIT
  const families = new Map();
  const familyId = "fam-1111";
  families.set(digestSessionToken(refreshToken1).toString("hex"), {
    familyId,
    used: false,
    revoked: false
  });
  let committedTransactions = 0;

  const pool = {
    async connect() {
      let stagedOps = [];
      return {
        async query(sql, params = []) {
          const statement = String(sql).trim();
          if (statement === "BEGIN") { stagedOps = []; return { rows: [] }; }
          if (statement === "ROLLBACK") { stagedOps = []; return { rows: [] }; }
          if (statement === "COMMIT") {
            for (const op of stagedOps) op();
            committedTransactions += 1;
            return { rows: [] };
          }
          if (statement.includes("worksphere_auth.rotate_refresh_token")) {
            const curHex = params[0].toString("hex");
            const nextRefHex = params[1].toString("hex");
            const record = families.get(curHex);
            if (!record) return { rows: [{ outcome: "invalid" }] };
            if (record.used) {
              stagedOps.push(() => {
                for (const entry of families.values()) {
                  if (entry.familyId === record.familyId) entry.revoked = true;
                }
              });
              return { rows: [{ outcome: "reuse_detected", family_id: record.familyId, user_id: userRow.id }] };
            }
            if (record.revoked) return { rows: [{ outcome: "revoked" }] };
            stagedOps.push(() => {
              record.used = true;
              families.set(nextRefHex, { familyId: record.familyId, used: false, revoked: false });
            });
            return {
              rows: [{
                outcome: "rotated",
                family_id: record.familyId,
                user_id: userRow.id,
                email: userRow.email,
                full_name: userRow.full_name,
                user_created_at: userRow.created_at,
                session_expires_at: new Date("2026-12-11T00:00:00Z"),
                refresh_expires_at: new Date("2027-01-03T00:00:00Z")
              }]
            };
          }
          return { rows: [] };
        },
        release() {}
      };
    }
  };

  const warnings = [];
  const handlers = createAuthHandlers({
    pool,
    nodeEnv: "test",
    enableRefreshTokens: true,
    diagnosticLogger: { warn: (...args) => warnings.push(args) },
    createTokenFn: () => nextSessionTokens.shift(),
    createRefreshTokenFn: () => nextRefreshTokens.shift()
  });

  // First refresh succeeds and commits rotation
  const okRes = mockResponse();
  await handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${refreshToken1}` } }, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(committedTransactions, 1);
  assert.ok(okRes.headers["set-cookie"][0].startsWith(`__Host-worksphere_session=${sessionToken2}`));
  assert.ok(okRes.headers["set-cookie"][1].startsWith(`__Host-worksphere_refresh=${refreshToken2}`));

  // Replay of already-used refreshToken1 detects reuse, commits revocation of family (including refreshToken2), and returns 401
  const replayRes = mockResponse();
  await handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${refreshToken1}` } }, replayRes);
  assert.equal(replayRes.statusCode, 401);
  assert.equal(committedTransactions, 2, "reuse revocation must commit rather than rollback");
  assert.equal(replayRes.body.error.code, "INVALID_REFRESH_TOKEN");
  assert.deepEqual(replayRes.headers["set-cookie"], [
    expiredSessionCookie("test"),
    expiredRefreshCookie("test")
  ]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][1].diagnosticId, "WORKSPHERE_REFRESH_REUSE_DETECTED");
  assert.doesNotMatch(JSON.stringify(warnings), new RegExp(`${refreshToken1}|${userRow.email}`));

  // Previously issued refreshToken2 must now be revoked too!
  const revokedRes = mockResponse();
  await handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${refreshToken2}` } }, revokedRes);
  assert.equal(revokedRes.statusCode, 401);
  assert.equal(revokedRes.body.error.code, "INVALID_REFRESH_TOKEN");
});

test("logout revokes both access session and refresh family even when access cookie is absent", async () => {
  const calls = [];
  const refreshToken = "f".repeat(43);
  const pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return { rows: [], rowCount: 1 };
    }
  };
  const handlers = createAuthHandlers({
    pool,
    nodeEnv: "test",
    enableRefreshTokens: true,
    ticketKey,
    ticketKeyId,
    ticketAudience
  });

  const res = mockResponse();
  await handlers.logout({ headers: { cookie: `__Host-worksphere_refresh=${refreshToken}` } }, res);
  assert.equal(res.statusCode, 204);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, "SELECT worksphere_auth.revoke_refresh_token_family($1)");
  assert.deepEqual(calls[0].params, [digestSessionToken(refreshToken)]);
  assert.deepEqual(res.headers["set-cookie"], [expiredSessionCookie("test"), expiredRefreshCookie("test")]);
});

test("auth-service config and gateway proxy support /api/v1/auth/refresh end to end", async (t) => {
  const enabledCfg = resolveAuthServiceConfig({
    NODE_ENV: "test",
    CORS_ORIGINS: "http://127.0.0.1:3100",
    WORKSPHERE_AUTH_DATABASE_URL: "postgresql://worksphere_authn:x@127.0.0.1:5432/worksphere_local_test",
    WORKSPHERE_AUTH_TICKET_KEY_ID: "k1",
    WORKSPHERE_AUTH_TICKET_KEY: Buffer.alloc(32, 3).toString("base64url"),
    WORKSPHERE_AUTH_ENVIRONMENT_ID: "test",
    WORKSPHERE_AUTH_EXPECTED_DATABASE: "worksphere_local_test",
    WORKSPHERE_AUTH_TICKET_AUDIENCE: "worksphere:test:worksphere_local_test",
    WORKSPHERE_AUTH_REFRESH_TOKENS: "1"
  });
  assert.equal(enabledCfg.enableRefreshTokens, true);

  const authApp = createAuthServiceApp({
    pool: {
      async connect() {
        return {
          async query(sql) {
            const s = String(sql).trim();
            if (s.includes("rotate_refresh_token")) {
              return {
                rows: [{
                  outcome: "rotated",
                  family_id: "fam-1",
                  user_id: userRow.id,
                  email: userRow.email,
                  full_name: userRow.full_name,
                  user_created_at: userRow.created_at,
                  session_expires_at: new Date("2026-12-11T00:00:00Z"),
                  refresh_expires_at: new Date("2027-01-03T00:00:00Z")
                }]
              };
            }
            return { rows: [] };
          },
          release() {}
        };
      }
    },
    nodeEnv: "test",
    corsOrigins: ["http://127.0.0.1:3100"],
    ticketKey,
    ticketKeyId,
    ticketAudience,
    trustedGatewayAddresses: ["127.0.0.1"],
    enableRefreshTokens: true
  });

  const authServer = createServer(authApp);
  await new Promise((resolve) => authServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => authServer.close(resolve)));

  const gatewayServer = createServer((req, res) => {
    proxyAuthenticationRequest(req, res, `http://127.0.0.1:${authServer.address().port}`, { clientIp: "203.0.113.5" });
  });
  await new Promise((resolve) => gatewayServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gatewayServer.close(resolve)));

  const refreshTok = "z".repeat(43);
  const res = await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: gatewayServer.address().port,
      path: "/api/v1/auth/refresh",
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:3100",
        Cookie: `__Host-worksphere_refresh=${refreshTok}`
      }
    }, (upstreamRes) => {
      const chunks = [];
      upstreamRes.on("data", (c) => chunks.push(c));
      upstreamRes.on("end", () => resolve({
        status: upstreamRes.statusCode,
        headers: upstreamRes.headers,
        json: JSON.parse(Buffer.concat(chunks).toString("utf8"))
      }));
    });
    req.on("error", reject);
    req.end();
  });

  assert.equal(res.status, 200);
  assert.equal(res.json.user.id, userRow.id);
  assert.equal(Array.isArray(res.headers["set-cookie"]), true);
  assert.equal(res.headers["set-cookie"].length, 2);

  // Also ensure router mounts /refresh only when enabled
  const router = createAuthRouter({
    pool: {},
    nodeEnv: "test",
    corsOrigins: ["http://127.0.0.1:3100"],
    ticketKey,
    ticketKeyId,
    ticketAudience,
    enableRefreshTokens: true
  });
  const paths = router.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
  assert.deepEqual(paths, ["/register", "/login", "/refresh", "/logout", "/me"]);
});

test("migration 0009 enforces canonical lock order (session advisory -> family advisory -> session_refresh_tokens -> user_sessions) and race serialization", async () => {
  const sql = (await readFile(migration0009Path, "utf8")).replace(/\r\n/g, "\n");
  const issueSection = sql.slice(
    sql.indexOf("CREATE FUNCTION worksphere_auth.issue_refresh_token"),
    sql.indexOf("CREATE FUNCTION worksphere_auth.rotate_refresh_token")
  );
  const rotateSection = sql.slice(
    sql.indexOf("CREATE FUNCTION worksphere_auth.rotate_refresh_token"),
    sql.indexOf("CREATE FUNCTION worksphere_auth.revoke_refresh_token_family")
  );
  const revokeFamilySection = sql.slice(
    sql.indexOf("CREATE FUNCTION worksphere_auth.revoke_refresh_token_family"),
    sql.indexOf("CREATE OR REPLACE FUNCTION worksphere_auth.revoke_session")
  );
  const revokeSessionSection = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION worksphere_auth.revoke_session"));

  // issue_refresh_token must discover session_id lock-free, take session advisory lock (Tier 0A),
  // and ONLY THEN lock user_sessions (Tier 2).
  const issueSessAdvIdx = issueSection.indexOf("worksphere_session:");
  const issueRowLockIdx = issueSection.indexOf("FOR UPDATE;");
  assert.ok(issueSessAdvIdx > -1 && issueRowLockIdx > issueSessAdvIdx,
    "issue_refresh_token must acquire session advisory lock before locking user_sessions");
  assert.doesNotMatch(
    issueSection.slice(0, issueSessAdvIdx),
    /\bFOR UPDATE\b/i,
    "issue_refresh_token must not acquire row locks before Tier 0A session advisory lock"
  );

  // revoke_session must acquire Tier 0A session advisory lock BEFORE discovering families,
  // then Tier 0B family advisory lock(s), then Tier 1 tokens, then Tier 2 sessions.
  const revSessAdvIdx = revokeSessionSection.indexOf("worksphere_session:");
  const revFamQueryIdx = revokeSessionSection.indexOf("FROM public.session_refresh_tokens AS srt");
  const revFamAdvIdx = revokeSessionSection.indexOf("worksphere_refresh_family:");
  const revSrtLockIdx = revokeSessionSection.indexOf("FROM public.session_refresh_tokens AS srt", revFamAdvIdx);
  const revFamLockMatch = /ORDER BY srt\.id ASC\s+FOR UPDATE;/i.exec(revokeSessionSection.slice(revFamAdvIdx));
  const revSessLockMatch = /ORDER BY sess\.id ASC\s+FOR UPDATE;/i.exec(revokeSessionSection.slice(revFamAdvIdx));
  assert.ok(
    revSessAdvIdx > -1 &&
    revFamQueryIdx > revSessAdvIdx &&
    revFamAdvIdx > revFamQueryIdx &&
    revSrtLockIdx > revFamAdvIdx &&
    revFamLockMatch &&
    revSessLockMatch &&
    revFamLockMatch.index < revSessLockMatch.index,
    "revoke_session must follow Tier 0A session lock -> family discovery/recheck -> Tier 0B family lock -> Tier 1 tokens -> Tier 2 sessions"
  );
  assert.doesNotMatch(
    revokeSessionSection.slice(0, revSessAdvIdx),
    /\bFOR UPDATE\b/i,
    "revoke_session must not acquire row locks before Tier 0A session advisory lock"
  );

  for (const [name, section] of [
    ["rotate_refresh_token", rotateSection],
    ["revoke_refresh_token_family", revokeFamilySection]
  ]) {
    const advIdx = section.indexOf("pg_advisory_xact_lock");
    const srtLockIdx = section.indexOf("FROM public.session_refresh_tokens AS srt", advIdx);
    const familyLockMatch = /ORDER BY srt\.id ASC\s+FOR UPDATE;/i.exec(section.slice(advIdx));
    const sessLockMatch = /ORDER BY sess\.id ASC\s+FOR UPDATE;/i.exec(section.slice(advIdx));
    assert.ok(
      advIdx > -1 &&
      srtLockIdx > advIdx &&
      familyLockMatch &&
      sessLockMatch &&
      familyLockMatch.index < sessLockMatch.index,
      `${name} must acquire family advisory lock -> session_refresh_tokens (ORDER BY id ASC) -> user_sessions (ORDER BY id ASC)`
    );
    assert.doesNotMatch(
      section,
      /WHERE\s+srt\.token_hash\s*=[\s\S]{0,80}FOR UPDATE/i,
      `${name} must not lock a single token row by token_hash before acquiring the family-wide lock`
    );
  }

  // Deterministic JS-level lock-hierarchy simulation for issue_refresh_token vs revoke_session
  // (reproduces Tier 0A serialization contract without claiming live PostgreSQL proof).
  let simSessionLock = Promise.resolve();
  function withSimSessionLock(fn) {
    const prev = simSessionLock;
    let release;
    simSessionLock = new Promise((resolve) => { release = resolve; });
    return prev.then(async () => {
      try { return await fn(); } finally { release(); }
    });
  }

  // Sub-case 1: revoke_session runs first while issue_refresh_token waits on Tier 0A -> issue rejects with 28000
  const simSessionsA = new Map([["sA", { id: "sA", revoked: false }]]);
  const simTokensA = [];
  async function simIssue(sessionId, familyId, delayMs = 0) {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return withSimSessionLock(async () => {
      const s = simSessionsA.get(sessionId);
      if (!s || s.revoked) throw Object.assign(new Error("Active session is required"), { code: "28000" });
      simTokensA.push({ familyId, sessionId, revoked: false });
      return { familyId };
    });
  }
  async function simRevoke(sessionId, delayMs = 0) {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return withSimSessionLock(async () => {
      const s = simSessionsA.get(sessionId);
      if (!s) return false;
      const fams = new Set(simTokensA.filter((t) => t.sessionId === sessionId).map((t) => t.familyId));
      for (const t of simTokensA) {
        if (fams.has(t.familyId)) t.revoked = true;
      }
      s.revoked = true;
      return true;
    });
  }

  const [revFirst, issSecond] = await Promise.allSettled([simRevoke("sA"), simIssue("sA", "fam-late", 5)]);
  assert.equal(revFirst.status, "fulfilled");
  assert.equal(issSecond.status, "rejected");
  assert.equal(issSecond.reason.code, "28000");
  assert.equal(simTokensA.length, 0);

  // Sub-case 2: issue_refresh_token commits first while revoke_session waits on Tier 0A -> revoke discovers & revokes fam
  simSessionsA.set("sB", { id: "sB", revoked: false });
  const simTokensB = [];
  async function simIssueB(sessionId, familyId) {
    return withSimSessionLock(async () => {
      const s = simSessionsA.get(sessionId);
      if (!s || s.revoked) throw Object.assign(new Error("Active session is required"), { code: "28000" });
      await Promise.resolve();
      simTokensB.push({ familyId, sessionId, revoked: false });
      return { familyId };
    });
  }
  async function simRevokeB(sessionId) {
    await Promise.resolve();
    return withSimSessionLock(async () => {
      const s = simSessionsA.get(sessionId);
      const fams = new Set(simTokensB.filter((t) => t.sessionId === sessionId).map((t) => t.familyId));
      for (const t of simTokensB) {
        if (fams.has(t.familyId)) t.revoked = true;
      }
      s.revoked = true;
      return true;
    });
  }
  const [issFirst, revSecond] = await Promise.all([simIssueB("sB", "fam-new"), simRevokeB("sB")]);
  assert.equal(issFirst.familyId, "fam-new");
  assert.equal(revSecond, true);
  assert.equal(simSessionsA.get("sB").revoked, true);
  assert.equal(simTokensB.length, 1);
  assert.equal(simTokensB[0].revoked, true, "revoke_session must discover and revoke newly issued family under Tier 0A");

  // Deterministic async lock-ordered concurrency simulation for /refresh vs /refresh and /refresh vs /logout
  const tokens = new Map();
  const sessions = new Map();
  const r1 = "p".repeat(43);
  const r2 = "q".repeat(43);
  const s1 = "x".repeat(43);
  const s2 = "y".repeat(43);
  const familyId = "fam-race-1";
  const r1Hex = digestSessionToken(r1).toString("hex");
  const s1Hex = digestSessionToken(s1).toString("hex");

  sessions.set(s1Hex, { id: "s1", revoked: false });
  tokens.set(r1Hex, { id: "rt1", familyId, sessionHex: s1Hex, used: false, revoked: false });

  // Serialize critical lock acquisition in canonical order (tokens -> sessions)
  let tokenLock = Promise.resolve();
  function withCanonicalLocks(fn) {
    const prev = tokenLock;
    let release;
    tokenLock = new Promise((resolve) => { release = resolve; });
    return prev.then(async () => {
      try { return await fn(); } finally { release(); }
    });
  }

  let refIdx = 0;
  let sessIdx = 0;
  const issuedRefresh = [r2, "u".repeat(43), "v".repeat(43)];
  const issuedSession = [s2, "w".repeat(43), "z".repeat(43)];
  const runRevocation = (params) => withCanonicalLocks(async () => {
    const digestHex = params[0].toString("hex");
    const sessHit = sessions.get(digestHex);
    const tokHit = tokens.get(digestHex);
    const fam = tokHit?.familyId ?? [...tokens.values()].find((t) => t.sessionHex === digestHex)?.familyId;
    if (sessHit) sessHit.revoked = true;
    if (fam) {
      for (const t of tokens.values()) {
        if (t.familyId === fam) {
          t.revoked = true;
          const linked = sessions.get(t.sessionHex);
          if (linked) linked.revoked = true;
        }
      }
    }
    return { rowCount: 1, rows: [] };
  });

  const concurrentPool = {
    async connect() {
      let releaseTx;
      return {
        async query(queryText, params = []) {
          const stmt = String(queryText).trim();
          if (stmt === "BEGIN") {
            return { rows: [] };
          }
          if (stmt === "COMMIT" || stmt === "ROLLBACK") {
            releaseTx?.();
            releaseTx = null;
            return { rows: [] };
          }
          if (stmt.includes("revoke_session") || stmt.includes("revoke_refresh_token_family")) {
            return runRevocation(params);
          }
          if (stmt.includes("worksphere_auth.rotate_refresh_token")) {
            return withCanonicalLocks(async () => {
              const curHex = params[0].toString("hex");
              const nxtRefHex = params[1].toString("hex");
              const nxtSessHex = params[2].toString("hex");
              const row = tokens.get(curHex);
              if (!row) return { rows: [{ outcome: "invalid" }] };
              if (row.used) {
                for (const t of tokens.values()) {
                  if (t.familyId === row.familyId) {
                    t.revoked = true;
                    const sess = sessions.get(t.sessionHex);
                    if (sess) sess.revoked = true;
                  }
                }
                return { rows: [{ outcome: "reuse_detected", family_id: row.familyId, user_id: userRow.id }] };
              }
              const curSess = sessions.get(row.sessionHex);
              if (row.revoked || curSess?.revoked) return { rows: [{ outcome: "revoked" }] };
              curSess.revoked = true;
              row.used = true;
              sessions.set(nxtSessHex, { id: `s-${nxtSessHex.slice(0, 6)}`, revoked: false });
              tokens.set(nxtRefHex, { id: `rt-${nxtRefHex.slice(0, 6)}`, familyId: row.familyId, sessionHex: nxtSessHex, used: false, revoked: false });
              return {
                rows: [{
                  outcome: "rotated",
                  family_id: row.familyId,
                  user_id: userRow.id,
                  email: userRow.email,
                  full_name: userRow.full_name,
                  user_created_at: userRow.created_at,
                  session_expires_at: new Date("2026-12-11T00:00:00Z"),
                  refresh_expires_at: new Date("2027-01-03T00:00:00Z")
                }]
              };
            });
          }
          return { rows: [] };
        },
        release() { releaseTx?.(); }
      };
    },
    async query(queryText, params = []) {
      const stmt = String(queryText).trim();
      if (stmt.includes("revoke_session") || stmt.includes("revoke_refresh_token_family")) {
        return runRevocation(params);
      }
      return { rows: [] };
    }
  };

  const handlers = createAuthHandlers({
    pool: concurrentPool,
    nodeEnv: "test",
    enableRefreshTokens: true,
    createTokenFn: () => issuedSession[sessIdx++],
    createRefreshTokenFn: () => issuedRefresh[refIdx++]
  });

  // Race two /refresh requests on r1: 1 succeeds (200), 1 triggers reuse_detected (401) & kills family
  const res1 = mockResponse();
  const res2 = mockResponse();
  await Promise.all([
    handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${r1}` } }, res1),
    handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${r1}` } }, res2)
  ]);
  assert.deepEqual([res1.statusCode, res2.statusCode].sort(), [200, 401]);
  assert.equal([...tokens.values()].every((t) => t.revoked === true), true);
  assert.equal([...sessions.values()].every((s) => s.revoked === true), true);

  // Race /refresh with /logout on fresh family: serialized lock acquisition produces zero deadlocks & full revocation
  const fam2Refresh = "m".repeat(43);
  const fam2Sess = "n".repeat(43);
  sessions.set(digestSessionToken(fam2Sess).toString("hex"), { id: "s-fam2", revoked: false });
  tokens.set(digestSessionToken(fam2Refresh).toString("hex"), {
    id: "rt-fam2",
    familyId: "fam-race-2",
    sessionHex: digestSessionToken(fam2Sess).toString("hex"),
    used: false,
    revoked: false
  });
  const raceRefreshRes = mockResponse();
  const raceLogoutRes = mockResponse();
  await Promise.all([
    handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${fam2Refresh}` } }, raceRefreshRes),
    handlers.logout({ headers: { cookie: `__Host-worksphere_session=${fam2Sess}; __Host-worksphere_refresh=${fam2Refresh}` } }, raceLogoutRes)
  ]);
  assert.equal(raceLogoutRes.statusCode, 204);
  assert.ok([200, 401].includes(raceRefreshRes.statusCode));
  const fam2Tokens = [...tokens.values()].filter((t) => t.familyId === "fam-race-2");
  assert.equal(fam2Tokens.every((t) => t.revoked === true), true);
});
