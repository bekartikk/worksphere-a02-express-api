import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresPoolOptions } from "../../src/db/pool-config.js";

test("remote PostgreSQL always uses verified TLS despite connection URL downgrade flags", () => {
  const options = createPostgresPoolOptions(
    "postgresql://app.invalid/db?sslmode=disable&ssl=no-verify&application_name=worksphere",
    { nodeEnv: "production" }
  );
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
  const parsed = new URL(options.connectionString);
  assert.equal(parsed.hostname, "app.invalid");
  assert.equal(parsed.searchParams.has("sslmode"), false);
  assert.equal(parsed.searchParams.has("ssl"), false);
  assert.equal(parsed.searchParams.get("application_name"), "worksphere");
});

test("remote TLS classification honors the actual pg host override", () => {
  const options = createPostgresPoolOptions(
    "postgresql://localhost/db?host=postgres.internal&sslmode=disable",
    { nodeEnv: "development" }
  );
  assert.equal(options.ssl.rejectUnauthorized, true);
  assert.equal(new URL(options.connectionString).searchParams.get("host"), "postgres.internal");
});

test("local development preserves loopback plaintext and explicitly ignores inherited SSL settings", () => {
  const options = createPostgresPoolOptions(
    "postgresql://127.0.0.1/db?sslmode=disable",
    { nodeEnv: "development" }
  );
  assert.equal(options.ssl, false);
  assert.equal(new URL(options.connectionString).searchParams.has("sslmode"), false);
});

test("local verified TLS remains available and CA contents are passed to pg", () => {
  const ca = "-----BEGIN CERTIFICATE-----\nplaceholder\n-----END CERTIFICATE-----";
  const options = createPostgresPoolOptions(
    "postgresql://localhost/db?sslmode=verify-full",
    { nodeEnv: "test", caCertificate: ca }
  );
  assert.deepEqual(options.ssl, { rejectUnauthorized: true, ca });
});

test("production rejects loopback and socket connections and unsupported certificate URL paths", () => {
  assert.throws(() => createPostgresPoolOptions("postgresql://localhost/db", { nodeEnv: "production" }), /remote verified-TLS/u);
  assert.throws(() => createPostgresPoolOptions("postgresql://placeholder/db?host=%2Fvar%2Frun%2Fpostgresql", { nodeEnv: "production" }), /remote verified-TLS/u);
  assert.throws(() => createPostgresPoolOptions("postgresql://db.internal/db?sslrootcert=%2Ftmp%2Froot.pem", { nodeEnv: "production" }), /dedicated CA configuration/u);
  assert.throws(() => createPostgresPoolOptions("postgresql://localhost/db?sslmode=no-verify", { nodeEnv: "development" }), /cannot be disabled/u);
});

test("ambiguous host overrides fail closed", () => {
  assert.throws(() => createPostgresPoolOptions(
    "postgresql://localhost/db?host=db-a&host=db-b", { nodeEnv: "development" }
  ), /host is ambiguous/u);
});

test("repeated TLS URL parameters fail closed rather than relying on parser precedence", () => {
  assert.throws(() => createPostgresPoolOptions(
    "postgresql://localhost/db?sslmode=verify-full&SSLMODE=disable", { nodeEnv: "development" }
  ), /TLS connection parameters must not be repeated/u);
});
