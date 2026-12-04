import assert from "node:assert/strict";
import { resolveLoopbackDatabaseConfig } from "../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity, verifyDatabaseIdentity } from "../src/db/destination-identity.js";
import { withTransaction } from "../src/db/transactions.js";

const REQUIRED_ROLE = "worksphere_app";
const APPROVED_TEST_DATABASE_PATTERN = /^worksphere_task_test_[0-9a-f]{32}$/;

export function isTransactionIntegrationEnabled(source = process.env) {
  return source?.WORKSPHERE_RUN_TRANSACTION_INTEGRATION === "1";
}

function parseStrictPort(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error("WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT must be a base-10 integer string.");
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT must be between 1 and 65535.");
  }
  return port;
}

function resolveConfiguredPort(portValue) {
  if (portValue === undefined || portValue === null) return 5432;
  const text = typeof portValue === "number" ? String(portValue) : portValue;
  if (typeof text !== "string" || !/^\d+$/.test(text)) {
    throw new Error("WORKSPHERE_TEST_DATABASE_URL port must be a valid base-10 integer.");
  }
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error("WORKSPHERE_TEST_DATABASE_URL port must be between 1 and 65535.");
  }
  return parsed;
}

export async function resolveTransactionIntegrationTarget({
  connectionString,
  source = process.env,
  resolveConfig = resolveLoopbackDatabaseConfig
} = {}) {
  if (!isTransactionIntegrationEnabled(source)) {
    throw new Error("Transaction integration tests require WORKSPHERE_RUN_TRANSACTION_INTEGRATION=1.");
  }
  if (connectionString !== undefined) {
    throw new Error("Overriding WORKSPHERE_TEST_DATABASE_URL via connectionString is not allowed.");
  }

  const targetUrl = source?.WORKSPHERE_TEST_DATABASE_URL;
  if (typeof targetUrl !== "string" || !targetUrl) {
    throw new Error("WORKSPHERE_TEST_DATABASE_URL is required for transaction integration tests.");
  }

  const databaseName = source?.WORKSPHERE_TEST_EXPECTED_DATABASE;
  if (typeof databaseName !== "string" || databaseName.length === 0 || databaseName.trim() !== databaseName) {
    throw new Error("WORKSPHERE_TEST_EXPECTED_DATABASE is required for transaction integration tests.");
  }
  if (!APPROVED_TEST_DATABASE_PATTERN.test(databaseName)) {
    throw new Error("WORKSPHERE_TEST_EXPECTED_DATABASE must name an isolated local test database.");
  }

  const roleName = source?.WORKSPHERE_TEST_EXPECTED_ROLE;
  if (roleName !== REQUIRED_ROLE) {
    throw new Error("WORKSPHERE_TEST_EXPECTED_ROLE must be set to worksphere_app.");
  }

  const serverPort = parseStrictPort(source?.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT);
  const expectedIdentity = resolveExpectedDatabaseIdentity({
    databaseName,
    roleName,
    serverAddress: source?.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS,
    serverPort,
    localInstanceId: source?.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID
  });

  const connectionConfig = await resolveConfig(targetUrl);
  if (connectionConfig.host !== expectedIdentity.serverAddress) {
    throw new Error("WORKSPHERE_TEST_DATABASE_URL host does not match WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS.");
  }
  if (resolveConfiguredPort(connectionConfig.port) !== expectedIdentity.serverPort) {
    throw new Error("WORKSPHERE_TEST_DATABASE_URL port does not match WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT.");
  }
  if (connectionConfig.database !== expectedIdentity.databaseName) {
    throw new Error("WORKSPHERE_TEST_DATABASE_URL does not match WORKSPHERE_TEST_EXPECTED_DATABASE.");
  }
  if (connectionConfig.user !== expectedIdentity.roleName) {
    throw new Error("WORKSPHERE_TEST_DATABASE_URL must authenticate as worksphere_app.");
  }

  return Object.freeze({ connectionConfig, expectedIdentity });
}

export function createIdentityCheckedPool(pool, expectedIdentity, verifyIdentity = verifyDatabaseIdentity) {
  async function connect() {
    const client = await pool.connect();
    try {
      await verifyIdentity(client, expectedIdentity);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  }
  return {
    connect,
    async query(...args) {
      const client = await connect();
      try { return await client.query(...args); }
      finally { client.release(); }
    },
    async verify() {
      const client = await connect();
      client.release();
    },
    end() { return pool.end(); }
  };
}

export async function verifyTransactionIsolation(pool, expectedIdentity, {
  verifyIdentity = verifyDatabaseIdentity,
  transactionRunner = withTransaction
} = {}) {
  const checkedPool = createIdentityCheckedPool(pool, expectedIdentity, verifyIdentity);
  try {
    await checkedPool.verify();
    await transactionRunner(checkedPool, (client) => client.query(
      "SELECT set_config('app.current_user_id', $1, true)",
      ["f7052c31-21b3-4de5-9f5c-2d12e7a4db21"]
    ));
    const result = await checkedPool.query(
      "SELECT current_setting('app.current_user_id', true) AS current_user_id"
    );
    assert.ok(result.rows[0].current_user_id === null || result.rows[0].current_user_id === "");
  } finally {
    await checkedPool.end();
  }
}
