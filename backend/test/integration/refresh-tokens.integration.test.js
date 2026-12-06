import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checksumMigration, resolveLoopbackDatabaseConfig } from "../../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity, verifyDatabaseIdentity } from "../../src/db/destination-identity.js";
import { withTransaction } from "../../src/db/transactions.js";
import { createAuthHandlers } from "../../src/routes/auth.js";
import { createLoginTicket, decodeTicketKey } from "../../src/auth/login-tickets.js";
import { digestSessionToken } from "../../src/auth/sessions.js";

const enabled = process.env.WORKSPHERE_RUN_REFRESH_INTEGRATION === "1";
const targetDatabase = process.env.WORKSPHERE_REFRESH_TEST_EXPECTED_DATABASE;
const confirmDisposableDb = process.env.WORKSPHERE_REFRESH_TEST_CONFIRM_DISPOSABLE_DATABASE;
const appUrl = process.env.WORKSPHERE_REFRESH_TEST_DATABASE_URL;
const authUrl = process.env.WORKSPHERE_REFRESH_TEST_AUTH_DATABASE_URL;
const adminUrl = process.env.WORKSPHERE_REFRESH_TEST_ADMIN_DATABASE_URL;
const authTicketKeyValue = process.env.WORKSPHERE_REFRESH_TEST_AUTH_TICKET_KEY;
const authTicketKeyId = process.env.WORKSPHERE_REFRESH_TEST_AUTH_TICKET_KEY_ID;
const authEnvironmentId = process.env.WORKSPHERE_REFRESH_TEST_AUTH_ENVIRONMENT_ID;
const localServerAddress = process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS;
const localServerPort = Number(process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT);
const localInstanceId = process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID;

const gatedTest = enabled
  ? test
  : (name, cb) => test(name, {
      skip: "set WORKSPHERE_RUN_REFRESH_INTEGRATION=1 only for an isolated disposable PostgreSQL 17 database with migrations 0009 and 0012 applied"
    }, cb);

const DISPOSABLE_DB_NAME_PATTERN = /^worksphere_[a-z0-9_]*test_[0-9a-f]{32}$/;
const A04_MIGRATION_NAMES = [
  "0009_session_refresh_tokens.sql",
  "0012_refresh_token_lock_time_correction.sql"
];

function parseCookieValue(setCookieHeaders, cookieName) {
  const match = (setCookieHeaders ?? []).find((c) => c.startsWith(`${cookieName}=`));
  return match ? match.split("=")[1].split(";")[0] : null;
}

function createIdentityCheckedPool(pool, expectedIdentity) {
  let verified = false;
  return {
    async verify() {
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        verified = true;
      } finally {
        client.release();
      }
    },
    async connect() {
      assert.equal(verified, true);
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    },
    async query(sql, params) {
      assert.equal(verified, true);
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        return await client.query(sql, params);
      } finally {
        client.release();
      }
    },
    end() { return pool.end(); }
  };
}

function mockRes() {
  return {
    statusCode: null,
    body: undefined,
    headers: {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }
  };
}

// Bound pool connection acquisition and every server-side statement/lock wait.
// The shorter lock-observer deadline releases the barrier before query timeouts.
const DATABASE_OPERATION_TIMEOUT_MS = 30_000;
const LOCK_WAIT_TIMEOUT_MS = 15_000;
const LOCK_OBSERVER_QUERY_TIMEOUT_MS = 1_000;

async function advisoryLockKey(pool, lockName) {
  const result = await pool.query(
    "SELECT pg_catalog.hashtextextended($1, 0)::text AS lock_key",
    [lockName]
  );
  return result.rows[0].lock_key;
}

function advisoryLockParts(lockKey) {
  const value = BigInt(lockKey);
  return [
    BigInt.asUintN(32, value >> 32n).toString(),
    BigInt.asUintN(32, value).toString()
  ];
}

async function acquireAdvisoryBarrier(pool, lockKey) {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_catalog.pg_advisory_lock($1::bigint)", [lockKey]);
  } catch (error) {
    client.release(true);
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    let releaseError;
    try {
      const result = await client.query(
        "SELECT pg_catalog.pg_advisory_unlock($1::bigint) AS unlocked",
        [lockKey]
      );
      assert.equal(result.rows[0].unlocked, true, "test advisory barrier must be released");
    } catch (error) {
      releaseError = error;
    } finally {
      client.release(releaseError ? true : undefined);
    }
    if (releaseError) throw releaseError;
  };
}

async function waitForAdvisoryLockWait(observerClient, pid, lockKey, label) {
  const [classId, objectId] = advisoryLockParts(lockKey);
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await observerClient.query(`
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_locks
        WHERE pid = $1
          AND locktype = 'advisory'
          AND classid = $2::oid
          AND objid = $3::oid
          AND objsubid = 1
          AND NOT granted
      ) AS waiting
    `, [pid, classId, objectId]);
    if (Date.now() >= deadline) {
      assert.fail(`${label} exceeded the lock-wait observation deadline`);
    }
    if (result.rows[0].waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`${label} did not reach the expected advisory-lock wait`);
}

async function startBlockedOperation(authPool, observerClient, lockKey, operation) {
  const client = await authPool.connect();
  try {
    const pid = (await client.query("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0].pid;
    const query = client.query(operation.sql, operation.params);
    query.catch(() => {});
    let waitError = null;
    try {
      await waitForAdvisoryLockWait(observerClient, pid, lockKey, operation.label);
    } catch (error) {
      waitError = error;
    }
    return { client, pid, query, waitError };
  } catch (error) {
    client.release(true);
    throw error;
  }
}

async function runAdvisoryQueue(adminPool, authPool, observerClient, lockKey, operations) {
  const releaseBarrier = await acquireAdvisoryBarrier(adminPool, lockKey);
  const pending = [];
  let setupError;
  try {
    for (const operation of operations) {
      const started = await startBlockedOperation(authPool, observerClient, lockKey, operation);
      pending.push(started);
      if (started.waitError) throw started.waitError;
    }
  } catch (error) {
    setupError = error;
  } finally {
    try {
      await releaseBarrier();
    } catch (error) {
      setupError = setupError
        ? new AggregateError([setupError, error], "Could not release the advisory test barrier.")
        : error;
    }
  }

  const results = await Promise.all(pending.map(({ query }) =>
    query.then(
      (value) => ({ status: "fulfilled", value }),
      (reason) => ({ status: "rejected", reason })
    )
  ));
  for (const { client } of pending) client.release();
  if (setupError) throw setupError;
  return results;
}

async function assertRevocationTimestamps(adminPool, userId) {
  const result = await adminPool.query(`
    SELECT
      (SELECT count(*) FROM public.session_refresh_tokens
       WHERE user_id = $1 AND revoked_at IS NOT NULL AND revoked_at < created_at) AS invalid_token_times,
      (SELECT count(*) FROM public.user_sessions
       WHERE user_id = $1 AND revoked_at IS NOT NULL AND revoked_at < created_at) AS invalid_session_times
  `, [userId]);
  assert.equal(Number(result.rows[0].invalid_token_times), 0);
  assert.equal(Number(result.rows[0].invalid_session_times), 0);
}

gatedTest("migrations 0009 and 0012 enforce refresh rotation, revocation concurrency, and role separation", async () => {
  assert.ok(appUrl && authUrl && adminUrl && targetDatabase, "Missing refresh-token test DB URLs");
  assert.match(targetDatabase, DISPOSABLE_DB_NAME_PATTERN, "Must run only against a dedicated disposable test database");
  assert.equal(
    confirmDisposableDb,
    targetDatabase,
    "Set WORKSPHERE_REFRESH_TEST_CONFIRM_DISPOSABLE_DATABASE to the exact expected disposable database name"
  );
  assert.ok(authTicketKeyValue && authTicketKeyId && authEnvironmentId, "Missing auth ticket configuration");

  const migrationDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations");
  const expectedMigrations = await Promise.all(A04_MIGRATION_NAMES.map(async (name) => {
    const migrationPath = path.join(migrationDirectory, name);
    return {
      version: name.slice(0, 4),
      name,
      checksum: checksumMigration(await readFile(migrationPath, "utf8"))
    };
  }));
  const endpoint = { serverAddress: localServerAddress, serverPort: localServerPort, localInstanceId };
  const [appConfig, authConfig, adminConfig] = await Promise.all([
    resolveLoopbackDatabaseConfig(appUrl),
    resolveLoopbackDatabaseConfig(authUrl),
    resolveLoopbackDatabaseConfig(adminUrl)
  ]);
  for (const [role, cfg] of [
    ["worksphere_app", appConfig],
    ["worksphere_authn", authConfig],
    ["worksphere_migrator", adminConfig]
  ]) {
    assert.equal(cfg.database, targetDatabase, `${role} URL must target ${targetDatabase}`);
    assert.equal(cfg.user, role, `${role} URL must connect as ${role}`);
  }

  const { Pool } = pg;
  const poolTimeouts = {
    connectionTimeoutMillis: DATABASE_OPERATION_TIMEOUT_MS,
    statement_timeout: DATABASE_OPERATION_TIMEOUT_MS
  };
  const rawAppPool = new Pool({ ...appConfig, ...poolTimeouts, max: 2 });
  const rawAuthPool = new Pool({ ...authConfig, ...poolTimeouts, max: 6 });
  const rawAdminPool = new Pool({ ...adminConfig, ...poolTimeouts, max: 2 });
  const rawObserverPool = new Pool({
    ...adminConfig,
    connectionTimeoutMillis: LOCK_OBSERVER_QUERY_TIMEOUT_MS,
    statement_timeout: LOCK_OBSERVER_QUERY_TIMEOUT_MS,
    max: 1
  });
  const appPool = createIdentityCheckedPool(rawAppPool, resolveExpectedDatabaseIdentity({ databaseName: targetDatabase, roleName: "worksphere_app", ...endpoint }));
  const authPool = createIdentityCheckedPool(rawAuthPool, resolveExpectedDatabaseIdentity({ databaseName: targetDatabase, roleName: "worksphere_authn", ...endpoint }));
  const adminPool = createIdentityCheckedPool(rawAdminPool, resolveExpectedDatabaseIdentity({ databaseName: targetDatabase, roleName: "worksphere_migrator", ...endpoint }));
  const observerPool = createIdentityCheckedPool(rawObserverPool, resolveExpectedDatabaseIdentity({ databaseName: targetDatabase, roleName: "worksphere_migrator", ...endpoint }));

  const insertedUserIds = [];
  let insertedTicketKeyId = null;
  let observerClient = null;
  let targetVerified = false;
  let primaryFailure = null;
  const suffix = randomUUID();
  const ticketKey = decodeTicketKey(authTicketKeyValue);
  const ticketAudience = `worksphere:${authEnvironmentId}:${targetDatabase}`;

  try {
    await Promise.all([
      appPool.verify(),
      authPool.verify(),
      adminPool.verify(),
      observerPool.verify()
    ]);
    observerClient = await observerPool.connect();

    const serverVersion = await adminPool.query(
      "SELECT pg_catalog.current_setting('server_version_num')::integer AS version"
    );
    assert.ok(
      serverVersion.rows[0].version >= 170000 && serverVersion.rows[0].version < 180000,
      "Refresh-token integration tests require PostgreSQL 17"
    );

    const migrationRows = await adminPool.query(`
      SELECT version, name, checksum
      FROM worksphere_meta.schema_migrations
      WHERE version = ANY($1::text[])
    `, [expectedMigrations.map(({ version }) => version)]);
    assert.equal(migrationRows.rowCount, expectedMigrations.length,
      "migrations 0009 and 0012 must be applied separately before running this test");
    for (const expected of expectedMigrations) {
      const recorded = migrationRows.rows.find(({ version }) => version === expected.version);
      assert.ok(recorded, `migration ${expected.version} must be recorded`);
      assert.equal(recorded.name, expected.name);
      assert.equal(recorded.checksum.trim(), expected.checksum,
        `recorded migration ${expected.version} checksum must match the local source`);
    }

    const businessCounts = await adminPool.query(`
      SELECT
        (SELECT count(*) FROM public.organizations) AS organizations,
        (SELECT count(*) FROM public.users) AS users,
        (SELECT count(*) FROM public.organization_memberships) AS memberships,
        (SELECT count(*) FROM public.user_sessions) AS sessions,
        (SELECT count(*) FROM public.session_refresh_tokens) AS refresh_tokens,
        (SELECT count(*) FROM worksphere_auth.login_ticket_keys) AS login_ticket_keys,
        (SELECT count(*) FROM worksphere_auth.login_ticket_nonces) AS login_ticket_nonces
    `);
    assert.ok(
      Object.values(businessCounts.rows[0]).every((count) => Number(count) === 0),
      "Refusing fixture writes unless all WorkSphere identity/session tables are empty"
    );
    targetVerified = true;

    // worksphere_app must have zero direct or function privileges on refresh tokens
    const privs = await appPool.query(`
      SELECT
        pg_catalog.has_table_privilege(current_user, 'public.session_refresh_tokens', 'SELECT') AS app_select_refresh,
        pg_catalog.has_function_privilege(current_user, 'worksphere_auth.rotate_refresh_token(bytea,bytea,bytea,interval)', 'EXECUTE') AS app_exec_rotate
    `);
    assert.deepEqual(privs.rows[0], { app_select_refresh: false, app_exec_rotate: false });

    const ticketInsert = await adminPool.query(`
      INSERT INTO worksphere_auth.login_ticket_keys
        (key_id, key_bytes, environment_id, database_identity, audience, enabled, valid_until)
      VALUES ($1, $2, $3, $4, $5, true, NULL)
      RETURNING key_id
    `, [authTicketKeyId, ticketKey, authEnvironmentId, targetDatabase, ticketAudience]);
    if (ticketInsert.rowCount === 1) {
      insertedTicketKeyId = ticketInsert.rows[0].key_id;
    }

    const handlers = createAuthHandlers({
      pool: authPool,
      nodeEnv: "test",
      enableRefreshTokens: true,
      hashPasswordFn: async () => "scrypt$v1$N=32768,r=8,p=1,keylen=64$test$test",
      verifyPasswordFn: async () => true,
      createTokenFn: () => randomBytes(32).toString("base64url"),
      createRefreshTokenFn: () => randomBytes(32).toString("base64url"),
      createLoginTicketFn: createLoginTicket,
      ticketKey,
      ticketKeyId: authTicketKeyId,
      ticketAudience
    });

    async function registerFreshUser(tag) {
      const regRes = mockRes();
      await handlers.register({
        body: { name: `Refresh ${tag}`, email: `refresh-${tag}-${suffix}@example.test`, password: "StrongPassword!123" }
      }, regRes);
      assert.equal(regRes.statusCode, 201);
      insertedUserIds.push(regRes.body.user.id);
      return {
        userId: regRes.body.user.id,
        sessionToken: parseCookieValue(regRes.headers["set-cookie"], "__Host-worksphere_session"),
        refreshToken: parseCookieValue(regRes.headers["set-cookie"], "__Host-worksphere_refresh")
      };
    }

    // 1. Concurrent double-rotation of the same token -> [200, 401] and committed family revocation
    const user1 = await registerFreshUser("same-token");
    const [rA, rB] = await Promise.all([
      (() => { const r = mockRes(); return handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${user1.refreshToken}` } }, r).then(() => r); })(),
      (() => { const r = mockRes(); return handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${user1.refreshToken}` } }, r).then(() => r); })()
    ]);
    assert.deepEqual([rA.statusCode, rB.statusCode].sort(), [200, 401]);
    const user1Counts = await withTransaction(adminPool, async (client) => (await client.query(`
      SELECT
        (SELECT count(*) FROM public.session_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_refresh,
        (SELECT count(*) FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions
    `, [user1.userId])).rows[0]);
    assert.equal(Number(user1Counts.active_refresh), 0);
    assert.equal(Number(user1Counts.active_sessions), 0);

    // 2. Concurrent rotation of DIFFERENT tokens in the same family (old replayed token vs active child)
    const user2 = await registerFreshUser("diff-tokens");
    const step2 = mockRes();
    await handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${user2.refreshToken}` } }, step2);
    assert.equal(step2.statusCode, 200);
    const user2Refresh2 = parseCookieValue(step2.headers["set-cookie"], "__Host-worksphere_refresh");

    const [diffOld, diffNew] = await Promise.all([
      (() => { const r = mockRes(); return handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${user2.refreshToken}` } }, r).then(() => r); })(),
      (() => { const r = mockRes(); return handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${user2Refresh2}` } }, r).then(() => r); })()
    ]);
    assert.equal([diffOld.statusCode, diffNew.statusCode].some((c) => c === 503), false, "concurrent family-token rotation must never deadlock (503)");
    assert.equal(diffOld.statusCode, 401);
    assert.ok([200, 401].includes(diffNew.statusCode));
    const user2Counts = await adminPool.query(`
      SELECT
        (SELECT count(*) FROM public.session_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_refresh,
        (SELECT count(*) FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions
    `, [user2.userId]);
    assert.equal(Number(user2Counts.rows[0].active_refresh), 0);
    assert.equal(Number(user2Counts.rows[0].active_sessions), 0);

    // 3. Family revocation and rotation are queued behind the exact family lock.
    async function prepareRotatableFamily(tag) {
      const user = await registerFreshUser(tag);
      const firstRotation = mockRes();
      await handlers.refresh({
        headers: { cookie: `__Host-worksphere_refresh=${user.refreshToken}` }
      }, firstRotation);
      assert.equal(firstRotation.statusCode, 200);
      return {
        ...user,
        activeRefreshToken: parseCookieValue(firstRotation.headers["set-cookie"], "__Host-worksphere_refresh")
      };
    }

    async function runFamilyRevocationQueue(user, firstOperation) {
      const activeHash = digestSessionToken(user.activeRefreshToken);
      const familyResult = await adminPool.query(
        "SELECT family_id FROM public.session_refresh_tokens WHERE token_hash = $1",
        [activeHash]
      );
      assert.equal(familyResult.rowCount, 1);
      const lockKey = await advisoryLockKey(
        adminPool,
        `worksphere_refresh_family:${familyResult.rows[0].family_id}`
      );
      const nextRefreshHash = digestSessionToken(randomBytes(32).toString("base64url"));
      const nextSessionHash = digestSessionToken(randomBytes(32).toString("base64url"));
      const revokeOperation = {
        label: "family revocation",
        sql: "SELECT worksphere_auth.revoke_refresh_token_family($1) AS revoked",
        params: [digestSessionToken(user.refreshToken)]
      };
      const rotateOperation = {
        label: "refresh rotation",
        sql: "SELECT * FROM worksphere_auth.rotate_refresh_token($1, $2, $3)",
        params: [activeHash, nextRefreshHash, nextSessionHash]
      };
      const operations = firstOperation === "revoke"
        ? [revokeOperation, rotateOperation]
        : [rotateOperation, revokeOperation];
      const results = await runAdvisoryQueue(adminPool, authPool, observerClient, lockKey, operations);
      return { results, firstOperation };
    }

    const user3 = await prepareRotatableFamily("family-revoke-first");
    const revokeFirst = await runFamilyRevocationQueue(user3, "revoke");
    assert.equal(revokeFirst.results[0].status, "fulfilled");
    assert.equal(revokeFirst.results[0].value.rows[0].revoked, true);
    assert.equal(revokeFirst.results[1].status, "fulfilled");
    assert.equal(revokeFirst.results[1].value.rows[0].outcome, "revoked");

    const user3b = await prepareRotatableFamily("family-rotate-first");
    const rotateFirst = await runFamilyRevocationQueue(user3b, "rotate");
    assert.equal(rotateFirst.results[0].status, "fulfilled");
    assert.equal(rotateFirst.results[0].value.rows[0].outcome, "rotated");
    assert.equal(rotateFirst.results[1].status, "fulfilled");
    assert.equal(rotateFirst.results[1].value.rows[0].revoked, true);

    for (const user of [user3, user3b]) {
      const counts = await adminPool.query(`
        SELECT
          (SELECT count(*) FROM public.session_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_refresh,
          (SELECT count(*) FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions
      `, [user.userId]);
      assert.equal(Number(counts.rows[0].active_refresh), 0);
      assert.equal(Number(counts.rows[0].active_sessions), 0);
      await assertRevocationTimestamps(adminPool, user.userId);
    }

    // 4. Refresh vs logout concurrency on active family
    const user4 = await registerFreshUser("refresh-vs-logout");
    const [refreshOut, logoutOut] = await Promise.all([
      (() => { const r = mockRes(); return handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${user4.refreshToken}` } }, r).then(() => r); })(),
      (() => { const r = mockRes(); return handlers.logout({ headers: { cookie: `__Host-worksphere_session=${user4.sessionToken}; __Host-worksphere_refresh=${user4.refreshToken}` } }, r).then(() => r); })()
    ]);
    assert.equal(logoutOut.statusCode, 204);
    assert.notEqual(refreshOut.statusCode, 503, "refresh vs logout must not deadlock");
    assert.ok([200, 401].includes(refreshOut.statusCode));
    const user4Counts = await adminPool.query(`
      SELECT
        (SELECT count(*) FROM public.session_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_refresh,
        (SELECT count(*) FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions
    `, [user4.userId]);
    assert.equal(Number(user4Counts.rows[0].active_refresh), 0);
    assert.equal(Number(user4Counts.rows[0].active_sessions), 0);

    // 5. issue_refresh_token vs revoke_session when NO family initially exists
    const legacyUserRes = await adminPool.query(
      "INSERT INTO public.users (email, password_hash, full_name) VALUES ($1, 'h', 'Legacy NoFamily') RETURNING id",
      [`refresh-legacy-nofam-${suffix}@example.test`]
    );
    const legacyUserId = legacyUserRes.rows[0].id;
    insertedUserIds.push(legacyUserId);
    const legacySessionToken = randomBytes(32).toString("base64url");
    const legacySessionHash = digestSessionToken(legacySessionToken);
    const standaloneRefreshHash = digestSessionToken(randomBytes(32).toString("base64url"));
    const legacySessionRes = await adminPool.query(
      "INSERT INTO public.user_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '7 days') RETURNING id",
      [legacyUserId, legacySessionHash]
    );
    const legacySessionId = legacySessionRes.rows[0].id;
    const noFamilyLockKey = await advisoryLockKey(
      adminPool,
      `worksphere_session:${legacySessionId}`
    );
    const noFamilyResults = await runAdvisoryQueue(adminPool, authPool, observerClient, noFamilyLockKey, [
      {
        label: "refresh-token issuance",
        sql: "SELECT * FROM worksphere_auth.issue_refresh_token($1, $2)",
        params: [legacySessionHash, standaloneRefreshHash]
      },
      {
        label: "session revocation",
        sql: "SELECT worksphere_auth.revoke_session($1) AS revoked",
        params: [legacySessionHash]
      }
    ]);
    assert.equal(noFamilyResults[0].status, "fulfilled");
    assert.equal(noFamilyResults[1].status, "fulfilled");
    assert.equal(noFamilyResults[1].value.rows[0].revoked, true);
    const noFamCounts = await adminPool.query(`
      SELECT
        (SELECT count(*) FROM public.session_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_refresh,
        (SELECT count(*) FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions
    `, [legacyUserId]);
    assert.equal(Number(noFamCounts.rows[0].active_refresh), 0, "revoke_session must not leave an unrevoked refresh token if issue_refresh_token committed first");
    assert.equal(Number(noFamCounts.rows[0].active_sessions), 0);
    await assertRevocationTimestamps(adminPool, legacyUserId);

    // 6. Queue revocation before issuance when a family already exists.
    const user5 = await registerFreshUser("issue-vs-revoke-existing-fam");
    const user5SessHash = digestSessionToken(user5.sessionToken);
    const secondFamRefreshHash = digestSessionToken(randomBytes(32).toString("base64url"));
    const user5SessionRes = await adminPool.query(
      "SELECT id FROM public.user_sessions WHERE token_hash = $1",
      [user5SessHash]
    );
    assert.equal(user5SessionRes.rowCount, 1);
    const existingFamilyLockKey = await advisoryLockKey(
      adminPool,
      `worksphere_session:${user5SessionRes.rows[0].id}`
    );
    const existingFamilyResults = await runAdvisoryQueue(adminPool, authPool, observerClient, existingFamilyLockKey, [
      {
        label: "session revocation",
        sql: "SELECT worksphere_auth.revoke_session($1) AS revoked",
        params: [user5SessHash]
      },
      {
        label: "refresh-token issuance",
        sql: "SELECT * FROM worksphere_auth.issue_refresh_token($1, $2)",
        params: [user5SessHash, secondFamRefreshHash]
      }
    ]);
    assert.equal(existingFamilyResults[0].status, "fulfilled");
    assert.equal(existingFamilyResults[0].value.rows[0].revoked, true);
    assert.equal(existingFamilyResults[1].status, "rejected");
    assert.equal(existingFamilyResults[1].reason.code, "28000");
    const user5Counts = await adminPool.query(`
      SELECT
        (SELECT count(*) FROM public.session_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_refresh,
        (SELECT count(*) FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions
    `, [user5.userId]);
    assert.equal(Number(user5Counts.rows[0].active_refresh), 0, "all families including a concurrently attached family must be revoked");
    assert.equal(Number(user5Counts.rows[0].active_sessions), 0);
    await assertRevocationTimestamps(adminPool, user5.userId);

    // 7. Concurrent rotate(newToken) vs revoke_session(oldSession) on different tokens/sessions in the same family
    const user6 = await registerFreshUser("rotate-new-vs-revoke-old-sess");
    const step6 = mockRes();
    await handlers.refresh({ headers: { cookie: `__Host-worksphere_refresh=${user6.refreshToken}` } }, step6);
    assert.equal(step6.statusCode, 200);
    const user6Refresh2 = parseCookieValue(step6.headers["set-cookie"], "__Host-worksphere_refresh");
    const user6SessionHash = digestSessionToken(user6.sessionToken);
    const user6SessionRow = await adminPool.query(
      "SELECT id FROM public.user_sessions WHERE token_hash = $1",
      [user6SessionHash]
    );
    assert.equal(user6SessionRow.rowCount, 1);
    const user6SessionLockKey = await advisoryLockKey(
      adminPool,
      `worksphere_session:${user6SessionRow.rows[0].id}`
    );
    const releaseSessionBarrier = await acquireAdvisoryBarrier(adminPool, user6SessionLockKey);
    let blockedRevoke;
    let failure = null;
    let rotateNewRes;
    let newRefreshRow;
    try {
      blockedRevoke = await startBlockedOperation(authPool, observerClient, user6SessionLockKey, {
        label: "session revocation",
        sql: "SELECT worksphere_auth.revoke_session($1) AS revoked",
        params: [user6SessionHash]
      });
      if (blockedRevoke.waitError) throw blockedRevoke.waitError;

      rotateNewRes = mockRes();
      await handlers.refresh({
        headers: { cookie: `__Host-worksphere_refresh=${user6Refresh2}` }
      }, rotateNewRes);
      assert.equal(rotateNewRes.statusCode, 200);
      const newRefreshToken = parseCookieValue(
        rotateNewRes.headers["set-cookie"],
        "__Host-worksphere_refresh"
      );
      newRefreshRow = await adminPool.query(
        "SELECT created_at FROM public.session_refresh_tokens WHERE token_hash = $1",
        [digestSessionToken(newRefreshToken)]
      );
      assert.equal(newRefreshRow.rowCount, 1);
    } catch (error) {
      failure = error;
    } finally {
      try {
        await releaseSessionBarrier();
      } catch (error) {
        failure = failure
          ? new AggregateError([failure, error], "Session advisory barrier cleanup failed.")
          : error;
      }
      if (blockedRevoke) {
        const revokeResult = await blockedRevoke.query.then(
          (value) => ({ status: "fulfilled", value }),
          (reason) => ({ status: "rejected", reason })
        );
        blockedRevoke.client.release(revokeResult.status === "rejected" ? true : undefined);
        if (revokeResult.status === "rejected") {
          failure = failure
            ? new AggregateError([failure, revokeResult.reason], "Session revocation also failed.")
            : revokeResult.reason;
        } else if (revokeResult.value.rows[0].revoked !== true) {
          failure = failure ?? new Error("Session revocation did not revoke the target session.");
        }
      }
    }
    if (failure) throw failure;
    const user6Counts = await adminPool.query(`
      SELECT
        (SELECT count(*) FROM public.session_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS active_refresh,
        (SELECT count(*) FROM public.user_sessions WHERE user_id = $1 AND revoked_at IS NULL) AS active_sessions
    `, [user6.userId]);
    assert.equal(Number(user6Counts.rows[0].active_refresh), 0);
    assert.equal(Number(user6Counts.rows[0].active_sessions), 0);
    await assertRevocationTimestamps(adminPool, user6.userId);
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    if (observerClient) {
      try {
        observerClient.release();
      } catch (closeError) {
        cleanupErrors.push(new Error(`Observer client release failed: ${closeError.message}`));
      }
    }
    if (targetVerified && insertedUserIds.length > 0) {
      for (const [label, sql, params] of [
        ["session_refresh_tokens", "DELETE FROM public.session_refresh_tokens WHERE user_id = ANY($1::uuid[])", [insertedUserIds]],
        ["user_sessions", "DELETE FROM public.user_sessions WHERE user_id = ANY($1::uuid[])", [insertedUserIds]],
        ["users", "DELETE FROM public.users WHERE id = ANY($1::uuid[])", [insertedUserIds]]
      ]) {
        try {
          await adminPool.query(sql, params);
        } catch (cleanupError) {
          cleanupErrors.push(new Error(`Cleanup failed for ${label}: ${cleanupError.message}`));
        }
      }
    }
    if (targetVerified && insertedTicketKeyId !== null) {
      try {
        await adminPool.query("DELETE FROM worksphere_auth.login_ticket_keys WHERE key_id = $1", [insertedTicketKeyId]);
      } catch (cleanupError) {
        cleanupErrors.push(new Error(`Cleanup failed for login_ticket_keys: ${cleanupError.message}`));
      }
    }
    try {
      await Promise.all([appPool.end(), authPool.end(), adminPool.end(), observerPool.end()]);
    } catch (closeError) {
      cleanupErrors.push(new Error(`Pool close failed: ${closeError.message}`));
    }
    if (cleanupErrors.length > 0) {
      if (primaryFailure) {
        primaryFailure.message = `${primaryFailure.message} (cleanup errors: ${cleanupErrors.map((e) => e.message).join("; ")})`;
      } else {
        throw new AggregateError(cleanupErrors, "A04 refresh integration cleanup failed.");
      }
    }
  }
});
