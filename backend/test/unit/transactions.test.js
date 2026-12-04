import test from "node:test";
import assert from "node:assert/strict";
import { withTransaction } from "../../src/db/transactions.js";
import { TenantAccessError, withTenantContext } from "../../src/db/tenant-context.js";
import {
  isTransactionIntegrationEnabled,
  resolveTransactionIntegrationTarget,
  verifyTransactionIsolation
} from "../transactions-integration-safety.js";

function fakePool({ fail = [], membership = true } = {}) {
  const calls = [];
  const releases = [];
  const client = {
    async query(sql, params = []) {
      const normalized = String(sql).trim();
      calls.push({ sql: normalized, params });
      if (fail.includes(normalized)) throw new Error(`${normalized} failed`);
      if (normalized.includes("is_current_member")) {
        return { rowCount: 1, rows: [{ is_member: membership }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release(error) { releases.push(error ?? null); }
  };
  return { calls, releases, client, pool: { async connect() { return client; } } };
}

test("transaction commits and releases a clean client", async () => {
  const fake = fakePool();
  assert.equal(await withTransaction(fake.pool, async () => "done"), "done");
  assert.deepEqual(fake.calls.map(({ sql }) => sql), ["BEGIN", "COMMIT"]);
  assert.deepEqual(fake.releases, [null]);
});

test("BEGIN failure discards the uncertain client without attempting rollback", async () => {
  const fake = fakePool({ fail: ["BEGIN"] });
  await assert.rejects(withTransaction(fake.pool, async () => {}), /BEGIN failed/);
  assert.deepEqual(fake.calls.map(({ sql }) => sql), ["BEGIN"]);
  assert.match(fake.releases[0].message, /discard/);
});

test("COMMIT failure attempts rollback and discards the client", async () => {
  const fake = fakePool({ fail: ["COMMIT"] });
  await assert.rejects(withTransaction(fake.pool, async () => {}), /COMMIT failed/);
  assert.deepEqual(fake.calls.map(({ sql }) => sql), ["BEGIN", "COMMIT", "ROLLBACK"]);
  assert.match(fake.releases[0].message, /discard/);
});

test("callback failure rolls back and preserves original error", async () => {
  const fake = fakePool();
  const failure = new Error("callback failed");
  await assert.rejects(withTransaction(fake.pool, async () => { throw failure; }), (error) => error === failure);
  assert.deepEqual(fake.calls.map(({ sql }) => sql), ["BEGIN", "ROLLBACK"]);
  assert.deepEqual(fake.releases, [null]);
});

test("ROLLBACK failure discards the client", async () => {
  const fake = fakePool({ fail: ["ROLLBACK"] });
  await assert.rejects(withTransaction(fake.pool, async () => { throw new Error("callback failed"); }), /callback failed/);
  assert.match(fake.releases[0].message, /discard/);
});

const userId = "f7052c31-21b3-4de5-9f5c-2d12e7a4db21";
const organizationId = "16bb8052-278f-48c3-9fbe-c0a83cfa8971";
const sessionTokenHash = "a".repeat(64);
const taskTestDatabase = "worksphere_task_test_0123456789abcdef0123456789abcdef";

test("tenant context uses session-backed identity and verifies membership before organization context", async () => {
  const fake = fakePool();
  await withTenantContext(fake.pool, { sessionTokenHash, organizationId }, async () => "ok");
  const userContext = fake.calls.findIndex(({ sql }) => sql.includes("app.current_session_token_hash"));
  const membership = fake.calls.findIndex(({ sql }) => sql.includes("is_current_member"));
  const orgContext = fake.calls.findIndex(({ sql }) => sql.includes("app.current_organization_id"));
  assert.ok(userContext < membership && membership < orgContext);
  assert.match(fake.calls[userContext].sql, /set_config\('app\.current_session_token_hash', \$1, true\)/);
  assert.deepEqual(fake.calls[userContext].params, [sessionTokenHash]);
  assert.match(fake.calls[orgContext].sql, /set_config\('app\.current_organization_id', \$1, true\)/);
});

test("non-members cannot set organization context", async () => {
  const fake = fakePool({ membership: false });
  await assert.rejects(withTenantContext(fake.pool, { sessionTokenHash, organizationId }, async () => {}), TenantAccessError);
  assert.equal(fake.calls.some(({ sql }) => sql.includes("app.current_organization_id")), false);
  assert.equal(fake.calls.at(-1).sql, "ROLLBACK");
});

test("invalid tenant IDs are rejected before acquiring a connection", async () => {
  let connects = 0;
  await assert.rejects(withTenantContext({ async connect() { connects++; } }, { sessionTokenHash: "bad", organizationId }, async () => {}), /session digest/);
  assert.equal(connects, 0);
});

const validTransactionEnv = Object.freeze({
  WORKSPHERE_RUN_TRANSACTION_INTEGRATION: "1",
  WORKSPHERE_TEST_DATABASE_URL: `postgres://worksphere_app:pw@127.0.0.1:5432/${taskTestDatabase}`,
  WORKSPHERE_TEST_EXPECTED_DATABASE: taskTestDatabase,
  WORKSPHERE_TEST_EXPECTED_ROLE: "worksphere_app",
  WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS: "127.0.0.1",
  WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT: "5432",
  WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID: "22222222-2222-4222-8222-222222222222"
});

test("transaction integration safety rejects missing/invalid opt-in, fallbacks, and missing identity settings", async () => {
  for (const invalidOptIn of [undefined, "", "0", "true", "yes", " 1 "]) {
    assert.equal(isTransactionIntegrationEnabled({ WORKSPHERE_RUN_TRANSACTION_INTEGRATION: invalidOptIn }), false);
  }
  assert.equal(isTransactionIntegrationEnabled({ WORKSPHERE_RUN_TRANSACTION_INTEGRATION: "1" }), true);

  let resolved = 0;
  const resolveConfig = async () => {
    resolved++;
    return { database: taskTestDatabase, user: "worksphere_app", host: "127.0.0.1", port: "5432" };
  };

  for (const invalidOptIn of [undefined, "", "0", "true", " 1 "]) {
    await assert.rejects(resolveTransactionIntegrationTarget({
      source: { ...validTransactionEnv, WORKSPHERE_RUN_TRANSACTION_INTEGRATION: invalidOptIn },
      resolveConfig
    }), /WORKSPHERE_RUN_TRANSACTION_INTEGRATION=1/);
  }

  // Fallback environment variables must not satisfy missing WORKSPHERE_TEST_EXPECTED_DATABASE.
  await assert.rejects(resolveTransactionIntegrationTarget({
    source: {
      ...validTransactionEnv,
      WORKSPHERE_TEST_EXPECTED_DATABASE: undefined,
      WORKSPHERE_EXPECTED_DATABASE: "worksphere_local_test",
      WORKSPHERE_TEST_AUTH_EXPECTED_DATABASE: "worksphere_local_test"
    },
    resolveConfig
  }), /WORKSPHERE_TEST_EXPECTED_DATABASE is required/);

  for (const badDb of [
    "worksphere",
    "production",
    "neondb",
    "postgres",
    "worksphere_test",
    "worksphere__test",
    "worksphere_test_0123456789abcdef0123456789abcdef",
    "worksphere_task_test_short",
    "worksphere_local_test",
    "worksphere_task_test",
    "other_test_db"
  ]) {
    await assert.rejects(resolveTransactionIntegrationTarget({
      source: { ...validTransactionEnv, WORKSPHERE_TEST_EXPECTED_DATABASE: badDb },
      resolveConfig
    }), /isolated local test database/);
  }

  for (const key of [
    "WORKSPHERE_TEST_DATABASE_URL",
    "WORKSPHERE_TEST_EXPECTED_DATABASE",
    "WORKSPHERE_TEST_EXPECTED_ROLE",
    "WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS",
    "WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT",
    "WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID"
  ]) {
    await assert.rejects(resolveTransactionIntegrationTarget({
      source: { ...validTransactionEnv, [key]: undefined },
      resolveConfig
    }));
  }
  assert.equal(resolved, 0, "missing opt-in, fallback, or identity settings must fail before URL resolution");

  const target = await resolveTransactionIntegrationTarget({ source: validTransactionEnv });
  assert.equal(target.expectedIdentity.databaseName, taskTestDatabase);
  assert.equal(target.connectionConfig.database, taskTestDatabase);
});

test("transaction integration safety validates strict ports, rejects overrides, and matches host/port/DB/role", async () => {
  const validResolve = async () => ({
    database: taskTestDatabase, user: "worksphere_app", host: "127.0.0.1", port: "5432"
  });

  for (const badPort of ["0", "65536", "abc", "-1", "5432.0", " 5432 ", "0x1538", "5.432e3"]) {
    await assert.rejects(resolveTransactionIntegrationTarget({
      source: { ...validTransactionEnv, WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT: badPort },
      resolveConfig: validResolve
    }), /WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT/);
  }

  await assert.rejects(resolveTransactionIntegrationTarget({
    connectionString: validTransactionEnv.WORKSPHERE_TEST_DATABASE_URL,
    source: validTransactionEnv,
    resolveConfig: validResolve
  }), /Overriding WORKSPHERE_TEST_DATABASE_URL via connectionString is not allowed/);

  for (const queryOverride of [
    `${validTransactionEnv.WORKSPHERE_TEST_DATABASE_URL}?host=evil.example`,
    `${validTransactionEnv.WORKSPHERE_TEST_DATABASE_URL}?hostaddr=198.51.100.9`,
    `${validTransactionEnv.WORKSPHERE_TEST_DATABASE_URL}?connectionstring=postgres://evil`
  ]) {
    await assert.rejects(resolveTransactionIntegrationTarget({
      source: { ...validTransactionEnv, WORKSPHERE_TEST_DATABASE_URL: queryOverride }
    }), /Host-routing query parameters are not allowed/);
  }

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: { ...validTransactionEnv, WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID: "not-a-uuid" },
    resolveConfig: validResolve
  }), /instance identity is required/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: validTransactionEnv,
    resolveConfig: async () => ({ database: "production", user: "worksphere_app", host: "127.0.0.1", port: "5432" })
  }), /WORKSPHERE_TEST_EXPECTED_DATABASE/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: { ...validTransactionEnv, WORKSPHERE_TEST_EXPECTED_ROLE: "worksphere_migrator" },
    resolveConfig: validResolve
  }), /must be set to worksphere_app/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: validTransactionEnv,
    resolveConfig: async () => ({ database: taskTestDatabase, user: "postgres", host: "127.0.0.1", port: "5432" })
  }), /must authenticate as worksphere_app/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: validTransactionEnv,
    resolveConfig: async () => ({ database: taskTestDatabase, user: "worksphere_app", host: "127.0.0.2", port: "5432" })
  }), /host does not match/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: validTransactionEnv,
    resolveConfig: async () => ({ database: taskTestDatabase, user: "worksphere_app", host: "127.0.0.1", port: "5433" })
  }), /port does not match/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: {
      ...validTransactionEnv,
      WORKSPHERE_TEST_DATABASE_URL: `postgres://worksphere_app:pw@127.0.0.1:5433/${taskTestDatabase}`
    }
  }), /port does not match/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: { ...validTransactionEnv, WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS: "198.51.100.9" },
    resolveConfig: validResolve
  }), /exact loopback IP/);

  await assert.rejects(resolveTransactionIntegrationTarget({
    source: {
      ...validTransactionEnv,
      WORKSPHERE_TEST_DATABASE_URL: `postgres://worksphere_app:pw@db.example.test:5432/${taskTestDatabase}`
    }
  }), /loopback PostgreSQL hosts/);
});

test("transaction integration verifies connected database identity before running transaction checks", async () => {
  const target = await resolveTransactionIntegrationTarget({ source: validTransactionEnv });
  assert.equal(target.connectionConfig.database, taskTestDatabase);
  assert.equal(target.connectionConfig.user, "worksphere_app");
  assert.equal(target.expectedIdentity.instanceMarker, "worksphere-local-instance:v1:22222222-2222-4222-8222-222222222222");

  const calls = [];
  const releases = [];
  let ended = false;
  let localSetting = null;
  const fakePool = {
    async connect() {
      return {
        async query(sql, params = []) {
          const text = String(sql).replace(/\s+/g, " ").trim();
          calls.push({ sql: text, params });
          if (text.includes("pg_catalog.current_database()")) {
            return {
              rows: [{
                database_name: taskTestDatabase,
                role_name: "worksphere_app",
                server_address: "127.0.0.1",
                server_port: 5432,
                instance_marker: target.expectedIdentity.instanceMarker
              }]
            };
          }
          if (text === "BEGIN") return { rows: [] };
          if (text.includes("set_config('app.current_user_id'")) { localSetting = params[0]; return { rows: [] }; }
          if (text === "COMMIT") { localSetting = null; return { rows: [] }; }
          if (text.includes("current_setting('app.current_user_id'")) {
            return { rows: [{ current_user_id: localSetting }] };
          }
          return { rows: [] };
        },
        release(error) { releases.push(error ?? null); }
      };
    },
    async end() { ended = true; }
  };

  await verifyTransactionIsolation(fakePool, target.expectedIdentity);
  assert.equal(ended, true);
  assert.match(calls[0].sql, /pg_catalog\.current_database\(\)/);
  assert.ok(calls.some(({ sql }) => sql.includes("set_config('app.current_user_id'")));
  assert.ok(calls.some(({ sql }) => sql.includes("current_setting('app.current_user_id'")));
  assert.deepEqual(releases, [null, null, null]);

  const validRow = {
    database_name: taskTestDatabase,
    role_name: "worksphere_app",
    server_address: "127.0.0.1",
    server_port: 5432,
    instance_marker: target.expectedIdentity.instanceMarker
  };

  // Individual port mismatch and instance-marker mismatch fail closed before any transaction SQL.
  for (const fieldOverride of [{ server_port: 5433 }, { instance_marker: "worksphere-local-instance:v1:33333333-3333-4333-8333-333333333333" }]) {
    let txSqlExecuted = false;
    let poolEnded = false;
    const poolReleases = [];
    await assert.rejects(verifyTransactionIsolation({
      async connect() {
        return {
          async query(sql) {
            if (String(sql).includes("pg_catalog.current_database()")) return { rows: [{ ...validRow, ...fieldOverride }] };
            txSqlExecuted = true;
            return { rows: [] };
          },
          release(error) { poolReleases.push(error ?? null); }
        };
      },
      async end() { poolEnded = true; }
    }, target.expectedIdentity), /did not match the provisioned local target/);
    assert.equal(txSqlExecuted, false);
    assert.equal(poolEnded, true);
    assert.equal(poolReleases.length, 1);
    assert.ok(poolReleases[0] instanceof Error);
  }

  // Subsequent pooled connection checkout mismatch (2nd connect inside withTransaction and 3rd connect on post-commit read).
  for (const failOnCheckout of [2, 3]) {
    let checkoutCount = 0;
    let postFailSql = false;
    let poolEnded = false;
    const checkoutReleases = [];
    await assert.rejects(verifyTransactionIsolation({
      async connect() {
        checkoutCount++;
        const currentCheckout = checkoutCount;
        return {
          async query(sql) {
            const text = String(sql);
            if (text.includes("pg_catalog.current_database()")) {
              return {
                rows: [currentCheckout === failOnCheckout
                  ? { ...validRow, server_port: 6432 }
                  : validRow]
              };
            }
            if (currentCheckout >= failOnCheckout) postFailSql = true;
            if (text.includes("current_setting")) return { rows: [{ current_user_id: null }] };
            return { rows: [] };
          },
          release(error) { checkoutReleases.push(error ?? null); }
        };
      },
      async end() { poolEnded = true; }
    }, target.expectedIdentity), /did not match the provisioned local target/);
    assert.equal(checkoutCount, failOnCheckout);
    assert.equal(postFailSql, false);
    assert.equal(poolEnded, true);
    assert.ok(checkoutReleases.at(-1) instanceof Error);
  }
});
