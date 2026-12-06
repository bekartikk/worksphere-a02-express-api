import test from "node:test";
import assert from "node:assert/strict";
import {
  APPROVED_A02_HTTP_DATABASE_PATTERN,
  buildA02HttpCleanupOperations,
  createA02HttpFixtureLedger,
  isA02HttpIntegrationEnabled,
  rememberA02HttpFixture,
  resolveA02HttpIntegrationTargets
} from "../a02-http-integration-safety.js";

const validDb = "worksphere_a02_http_test_0123456789abcdef0123456789abcdef";
const instanceId = "11111111-1111-4111-8111-111111111111";

function baseEnv(overrides = {}) {
  return {
    WORKSPHERE_RUN_A02_HTTP_INTEGRATION: "1",
    WORKSPHERE_A02_HTTP_TEST_EXPECTED_DATABASE: validDb,
    WORKSPHERE_A02_HTTP_TEST_SERVER_ADDRESS: "127.0.0.1",
    WORKSPHERE_A02_HTTP_TEST_SERVER_PORT: "5432",
    WORKSPHERE_A02_HTTP_TEST_INSTANCE_ID: instanceId,
    ...overrides
  };
}

test("isA02HttpIntegrationEnabled requires exact opt-in value 1", () => {
  assert.equal(isA02HttpIntegrationEnabled({}), false);
  assert.equal(isA02HttpIntegrationEnabled({ WORKSPHERE_RUN_A02_HTTP_INTEGRATION: "true" }), false);
  assert.equal(isA02HttpIntegrationEnabled({ WORKSPHERE_RUN_A02_HTTP_INTEGRATION: "1" }), true);
});

test("resolveA02HttpIntegrationTargets fails closed on missing opt-in, forbidden DB, non-loopback, or wrong roles", async () => {
  assert.match(validDb, APPROVED_A02_HTTP_DATABASE_PATTERN);

  await assert.rejects(() => resolveA02HttpIntegrationTargets({
    appUrl: `postgres://worksphere_app:pw@127.0.0.1:5432/${validDb}`,
    migratorUrl: `postgres://worksphere_migrator:pw@127.0.0.1:5432/${validDb}`,
    source: baseEnv({ WORKSPHERE_RUN_A02_HTTP_INTEGRATION: "0" })
  }), /WORKSPHERE_RUN_A02_HTTP_INTEGRATION=1/);

  await assert.rejects(() => resolveA02HttpIntegrationTargets({
    appUrl: "postgres://worksphere_app:pw@127.0.0.1:5432/worksphere_local_test",
    migratorUrl: "postgres://worksphere_migrator:pw@127.0.0.1:5432/worksphere_local_test",
    source: baseEnv({ WORKSPHERE_A02_HTTP_TEST_EXPECTED_DATABASE: "worksphere_local_test" })
  }), /worksphere_a02_http_test_<32-hex>/);

  await assert.rejects(() => resolveA02HttpIntegrationTargets({
    appUrl: `postgres://worksphere_app:pw@db.neon.tech:5432/${validDb}`,
    migratorUrl: `postgres://worksphere_migrator:pw@127.0.0.1:5432/${validDb}`,
    source: baseEnv()
  }));

  await assert.rejects(() => resolveA02HttpIntegrationTargets({
    appUrl: `postgres://worksphere_migrator:pw@127.0.0.1:5432/${validDb}`,
    migratorUrl: `postgres://worksphere_migrator:pw@127.0.0.1:5432/${validDb}`,
    source: baseEnv()
  }), /worksphere_app and worksphere_migrator/);

  await assert.rejects(() => resolveA02HttpIntegrationTargets({
    appUrl: `postgres://worksphere_app:pw@127.0.0.1:5433/${validDb}`,
    migratorUrl: `postgres://worksphere_migrator:pw@127.0.0.1:5432/${validDb}`,
    source: baseEnv()
  }), /WORKSPHERE_A02_HTTP_TEST_SERVER_PORT/);
});

test("resolveA02HttpIntegrationTargets accepts valid isolated loopback target", async () => {
  const target = await resolveA02HttpIntegrationTargets({
    appUrl: `postgres://worksphere_app:pw@127.0.0.1:5432/${validDb}`,
    migratorUrl: `postgres://worksphere_migrator:pw@127.0.0.1:5432/${validDb}`,
    source: baseEnv()
  });

  assert.equal(target.databaseName, validDb);
  assert.equal(target.appIdentity.roleName, "worksphere_app");
  assert.equal(target.migratorIdentity.roleName, "worksphere_migrator");
});

test("buildA02HttpCleanupOperations deletes trigger tables by owned organization IDs before dependent records", () => {
  const ledger = createA02HttpFixtureLedger();
  const orgId = "22222222-2222-4222-8222-222222222222";
  const userId = "33333333-3333-4333-8333-333333333333";
  const sessionId = "44444444-4444-4444-8444-444444444444";

  rememberA02HttpFixture(ledger, "organizations", { id: orgId, slug: "org-a" });
  rememberA02HttpFixture(ledger, "users", { id: userId, email: "user@example.test" });
  rememberA02HttpFixture(ledger, "sessions", { id: sessionId, userId });

  const ops = buildA02HttpCleanupOperations(ledger);
  const labels = ops.map((op) => op.label);
  assert.ok(labels.indexOf("notification outbox") < labels.indexOf("task comments"));
  assert.ok(labels.indexOf("task activity") < labels.indexOf("tasks"));
  assert.ok(labels.indexOf("tasks") < labels.indexOf("projects"));
  assert.ok(labels.indexOf("projects") < labels.indexOf("test organizations"));
  assert.ok(ops.every((op) => !/TRUNCATE/i.test(op.sql)));
  assert.ok(ops.every((op) => /WHERE /i.test(op.sql)));
});
