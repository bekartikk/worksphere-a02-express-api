import { resolveRemoteDatabaseConfig } from "../../src/db/migration-runner.js";
import test from "node:test";
import assert from "node:assert/strict";

const NEON_HOST = "ep-spring-sky-123456.us-east-2.aws.neon.tech";

test("remote migration config accepts a direct Neon endpoint and preserves verified TLS hostname", async () => {
  const config = await resolveRemoteDatabaseConfig(
    `postgresql://worksphere_migrator@${NEON_HOST}/worksphere`,
    { expectedHostname: NEON_HOST }
  );
  assert.equal(config.host, NEON_HOST);
  assert.equal(config.ssl.servername, NEON_HOST);
  assert.equal(config.ssl.rejectUnauthorized, true);
});

test("remote migration config rejects a structurally identified Neon pooler endpoint", async () => {
  await assert.rejects(resolveRemoteDatabaseConfig(
    "postgresql://worksphere_migrator@ep-spring-sky-123456-pooler.us-east-2.aws.neon.tech/worksphere",
    { expectedHostname: "ep-spring-sky-123456-pooler.us-east-2.aws.neon.tech" }
  ), /pooled Neon endpoint/u);
});

test("remote migration config rejects a URL hostname that differs from the independently configured endpoint", async () => {
  await assert.rejects(resolveRemoteDatabaseConfig(
    "postgresql://worksphere_migrator@ep-other-endpoint.us-east-2.aws.neon.tech/worksphere",
    { expectedHostname: NEON_HOST }
  ), /does not match the expected remote PostgreSQL hostname/u);
});

test("remote migration config requires a valid separately configured hostname", async () => {
  for (const expectedHostname of [undefined, "", " localhost ", "localhost", "db.example.test:5432", "db.example.test/path", "bad..example.test"]) {
    await assert.rejects(resolveRemoteDatabaseConfig(
      "postgresql://worksphere_migrator@db.example.test/worksphere",
      { expectedHostname }
    ));
  }
});

test("remote migration config does not reject pooler-like labels at unrelated providers", async () => {
  const config = await resolveRemoteDatabaseConfig(
    "postgresql://worksphere_migrator@ep-spring-sky-123456-pooler.db.example.net/worksphere",
    { expectedHostname: "ep-spring-sky-123456-pooler.db.example.net" }
  );
  assert.equal(config.host, "ep-spring-sky-123456-pooler.db.example.net");
  assert.equal(config.ssl.rejectUnauthorized, true);
});

test("remote migration config rejects invalid URLs without echoing the connection string", async () => {
  await assert.rejects(resolveRemoteDatabaseConfig("not-a-postgres-url"), {
    message: "MIGRATION_DATABASE_URL must be a valid PostgreSQL URL."
  });
  await assert.rejects(resolveRemoteDatabaseConfig("postgresql:///missing-host", { expectedHostname: NEON_HOST }), /specify a hostname/u);
});

test("remote migration config preserves non-Neon provider and verified TLS behavior", async () => {
  const providerHostname = "db.provider.example";
  const config = await resolveRemoteDatabaseConfig(
    `postgresql://worksphere_migrator@${providerHostname}/worksphere`,
    { expectedHostname: providerHostname }
  );
  assert.equal(config.host, providerHostname);
  assert.equal(config.ssl.servername, providerHostname);
  assert.equal(config.ssl.rejectUnauthorized, true);
});
