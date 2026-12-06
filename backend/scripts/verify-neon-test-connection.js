import fs from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import dotenv from "dotenv";
import pg from "pg";
import { parse as parsePgConnectionString } from "pg-connection-string";

const TEST_BRANCH_NAME = "worksphere-dev-test";
const TEST_BRANCH_ID = "br-polished-wave-bib5pey4";
const TEST_DATABASE_NAME = "neondb";
const TEST_ROLE_NAME = "worksphere_app";
const TEST_PROJECT_NAME = "worksphere-db";
const TEST_PROJECT_ID = "dry-unit-30442497";
const TEST_ENDPOINT_ID = "ep-long-cake-bi992cma";
const ENV_PATH = fileURLToPath(new URL("../.env.test", import.meta.url));
const FAILURE_MESSAGE = "Read-only Neon test verification failed.";
const FAILURE_STAGES = Object.freeze([
  "environment",
  "neon_metadata",
  "connection_validation",
  "postgres_connect",
  "inspection",
  "rollback",
  "client_close"
]);
const FAILURE_CATEGORIES = Object.freeze([
  "configuration_invalid",
  "metadata_rejected",
  "metadata_unavailable",
  "connection_target_rejected",
  "strict_channel_binding_unsupported",
  "authentication_or_network_failure",
  "inspection_failed",
  "transaction_cleanup_failed",
  "client_cleanup_failed",
  "unexpected_failure"
]);

class SafeVerifierFailure extends Error {
  constructor(stage, category) {
    super(FAILURE_MESSAGE);
    this.name = "SafeVerifierFailure";
    this.stage = FAILURE_STAGES.includes(stage) ? stage : "environment";
    this.category = FAILURE_CATEGORIES.includes(category) ? category : "unexpected_failure";
  }
}

function safeFailure(stage, category) {
  return new SafeVerifierFailure(stage, category);
}

export function formatSafeDiagnostic(error, fallbackStage = "environment") {
  const stage = FAILURE_STAGES.includes(error?.stage)
    ? error.stage
    : FAILURE_STAGES.includes(fallbackStage) ? fallbackStage : "environment";
  const category = error instanceof SafeVerifierFailure && FAILURE_CATEGORIES.includes(error.category)
    ? error.category
    : "unexpected_failure";
  return `${FAILURE_MESSAGE} stage=${stage} category=${category}`;
}

function requiredValue(values, key, stage = "environment") {
  const value = values[key]?.trim();
  if (!value) throw safeFailure(stage, "configuration_invalid");
  return value;
}

export function validateRequiredConfiguration(values) {
  for (const key of [
    "WORKSPHERE_NEON_TEST_DATABASE_URL",
    "WORKSPHERE_TEST_EXPECTED_ENDPOINT_ID",
    "WORKSPHERE_TEST_BRANCH_ID",
    "NEON_PROJECT_ID",
    "NEON_API_KEY"
  ]) {
    requiredValue(values, key);
  }
}

async function fetchNeonMetadata(values, resourcePath) {
  const apiKey = requiredValue(values, "NEON_API_KEY", "neon_metadata");
  let response;
  try {
    response = await fetch(`https://console.neon.tech/api/v2${resourcePath}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    throw safeFailure("neon_metadata", "metadata_unavailable");
  }
  if (!response.ok) throw safeFailure("neon_metadata", "metadata_rejected");
  try {
    return await response.json();
  } catch {
    throw safeFailure("neon_metadata", "metadata_unavailable");
  }
}

export function assertPinnedDevelopmentEndpointHostname(configuredHostname, endpoint) {
  if (endpoint?.id !== TEST_ENDPOINT_ID || endpoint?.branch_id !== TEST_BRANCH_ID ||
      endpoint?.pooler_enabled !== false) {
    throw safeFailure("neon_metadata", "metadata_rejected");
  }

  const trustedHostname = endpoint.host;
  if (typeof trustedHostname !== "string" || !trustedHostname.endsWith(".neon.tech") ||
      trustedHostname.split(".")[0] !== TEST_ENDPOINT_ID ||
      trustedHostname.toLowerCase().includes("pooler")) {
    throw safeFailure("neon_metadata", "metadata_rejected");
  }

  if (typeof configuredHostname !== "string" ||
      configuredHostname.toLowerCase() !== trustedHostname.toLowerCase()) {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }
  return trustedHostname;
}

export function assertPinnedProjectMetadata(project) {
  if (project?.id !== TEST_PROJECT_ID || project?.name !== TEST_PROJECT_NAME) {
    throw safeFailure("neon_metadata", "metadata_rejected");
  }
}

export function assertPinnedBranchMetadata(branch) {
  if (branch?.id !== TEST_BRANCH_ID || branch?.name !== TEST_BRANCH_NAME ||
      branch?.project_id !== TEST_PROJECT_ID) {
    throw safeFailure("neon_metadata", "metadata_rejected");
  }
}

export function assertPinnedEndpointMetadata(endpoint) {
  if (endpoint?.id !== TEST_ENDPOINT_ID || endpoint?.branch_id !== TEST_BRANCH_ID) {
    throw safeFailure("neon_metadata", "metadata_rejected");
  }
  return assertPinnedDevelopmentEndpointHostname(endpoint.host, endpoint);
}

export function assertPinnedNeonMetadata(project, branch, endpoint) {
  assertPinnedProjectMetadata(project);
  assertPinnedBranchMetadata(branch);
  return assertPinnedEndpointMetadata(endpoint);
}

export async function verifyNeonEndpointMetadata(values, url, expectedEndpointId) {
  const projectId = requiredValue(values, "NEON_PROJECT_ID");
  const branchId = requiredValue(values, "WORKSPHERE_TEST_BRANCH_ID");
  if (projectId !== TEST_PROJECT_ID || branchId !== TEST_BRANCH_ID || expectedEndpointId !== TEST_ENDPOINT_ID) {
    throw safeFailure("neon_metadata", "metadata_rejected");
  }
  if (!/^br-[a-z0-9-]+$/i.test(branchId)) {
    throw safeFailure("neon_metadata", "metadata_rejected");
  }

  const projectResponse = await fetchNeonMetadata(values, `/projects/${encodeURIComponent(projectId)}`);
  assertPinnedProjectMetadata(projectResponse.project);
  const branchResponse = await fetchNeonMetadata(
    values,
    `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}`
  );
  assertPinnedBranchMetadata(branchResponse.branch);
  const endpointResponse = await fetchNeonMetadata(
    values,
    `/projects/${encodeURIComponent(projectId)}/endpoints/${encodeURIComponent(expectedEndpointId)}`
  );
  const trustedHostname = assertPinnedEndpointMetadata(endpointResponse.endpoint);
  if (url.hostname.toLowerCase() !== trustedHostname.toLowerCase()) {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }
  return trustedHostname;
}

export function assertAllowedConnectionUrlParameters(url) {
  const parameters = [...url.searchParams];
  const strictChannelBindingRequested = parameters.length === 2 &&
    url.searchParams.getAll("sslmode").length === 1 &&
    url.searchParams.getAll("channel_binding").length === 1 &&
    url.searchParams.get("sslmode") === "require" &&
    url.searchParams.get("channel_binding") === "require";
  if (strictChannelBindingRequested) {
    throw safeFailure("connection_validation", "strict_channel_binding_unsupported");
  }

  const allowedParameters = new Map([["sslmode", "require"]]);
  const suppliedNames = new Set(parameters.map(([key]) => key));
  if (parameters.length !== allowedParameters.size ||
      suppliedNames.size !== parameters.length ||
      parameters.some(([key, value]) => allowedParameters.get(key) !== value)) {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }
}

function createReadOnlyConnection(values, trustedEndpointHostname) {
  const connectionString = requiredValue(values, "WORKSPHERE_NEON_TEST_DATABASE_URL");
  const expectedEndpointId = requiredValue(values, "WORKSPHERE_TEST_EXPECTED_ENDPOINT_ID");
  if (!/^ep-[a-z0-9-]+$/i.test(expectedEndpointId)) {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }

  let url;
  let parsed;
  try {
    url = new URL(connectionString);
    parsed = parsePgConnectionString(connectionString);
  } catch {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }
  if (expectedEndpointId !== TEST_ENDPOINT_ID || !trustedEndpointHostname ||
      url.hostname.toLowerCase() !== trustedEndpointHostname.toLowerCase() ||
      parsed.host?.toLowerCase() !== trustedEndpointHostname.toLowerCase()) {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }
  if (url.hash) throw safeFailure("connection_validation", "connection_target_rejected");
  assertAllowedConnectionUrlParameters(url);
  if (parsed.user !== TEST_ROLE_NAME || parsed.database !== TEST_DATABASE_NAME) {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }
  const configuredPort = parsed.port || url.searchParams.get("port") || "5432";
  if (configuredPort !== "5432") {
    throw safeFailure("connection_validation", "connection_target_rejected");
  }

  const config = { ...parsed };
  delete config.connectionString;
  delete config.hostaddr;
  config.host = trustedEndpointHostname;
  config.port = 5432;
  config.ssl = { rejectUnauthorized: true };
  config.options = "-c default_transaction_read_only=on -c statement_timeout=5000";
  config.connectionTimeoutMillis = 5000;
  config.query_timeout = 5000;
  return config;
}

export async function inspectDatabaseReadOnly(client) {
  let transactionStarted = false;
  try {
    await client.query("BEGIN READ ONLY");
    transactionStarted = true;
    const identity = await client.query(`
      SELECT current_database() AS database_name,
             current_user AS role_name,
             current_schema() AS schema_name
    `);
    const actual = identity.rows[0];
    if (actual.database_name !== TEST_DATABASE_NAME || actual.role_name !== TEST_ROLE_NAME) {
      throw new Error("Connected database identity did not match the test configuration.");
    }

    const schemas = await client.query(`
      SELECT schema_name
      FROM information_schema.schemata
      WHERE schema_name NOT IN ('information_schema', 'pg_catalog')
      ORDER BY schema_name
    `);
    const tables = await client.query(`
      SELECT table_schema, table_name
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema NOT IN ('information_schema', 'pg_catalog')
      ORDER BY table_schema, table_name
    `);
    const historyCheck = await client.query(
      "SELECT to_regclass('worksphere_meta.schema_migrations') IS NOT NULL AS exists"
    );

    let historyRows = [];
    if (historyCheck.rows[0].exists) {
      const history = await client.query(`
        SELECT version, name, checksum, applied_at
        FROM worksphere_meta.schema_migrations
        ORDER BY version
      `);
      historyRows = history.rows;
    }

    return {
      database: actual.database_name,
      role: actual.role_name,
      currentSchema: actual.schema_name,
      schemas: schemas.rows.map((row) => row.schema_name),
      tables: tables.rows,
      migrationHistoryExists: historyCheck.rows[0].exists,
      migrationHistory: historyRows
    };
  } catch (error) {
    if (error instanceof SafeVerifierFailure) throw error;
    throw safeFailure("inspection", "inspection_failed");
  } finally {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch {
        throw safeFailure("rollback", "transaction_cleanup_failed");
      }
    }
  }
}

export async function runReadOnlyClient(client) {
  try {
    try {
      await client.connect();
    } catch {
      throw safeFailure("postgres_connect", "authentication_or_network_failure");
    }
    return await inspectDatabaseReadOnly(client);
  } finally {
    try {
      await client.end();
    } catch {
      throw safeFailure("client_close", "client_cleanup_failed");
    }
  }
}

export async function verify() {
  let stage = "environment";
  let values;
  try {
    values = dotenv.parse(await fs.readFile(ENV_PATH));
  } catch {
    throw safeFailure("environment", "configuration_invalid");
  }

  try {
    validateRequiredConfiguration(values);

    stage = "connection_validation";
    let url;
    try {
      url = new URL(requiredValue(values, "WORKSPHERE_NEON_TEST_DATABASE_URL"));
    } catch (error) {
      if (error instanceof SafeVerifierFailure) throw error;
      throw safeFailure("connection_validation", "connection_target_rejected");
    }
    const endpointId = requiredValue(values, "WORKSPHERE_TEST_EXPECTED_ENDPOINT_ID");
    assertAllowedConnectionUrlParameters(url);

    stage = "neon_metadata";
    const trustedEndpointHostname = await verifyNeonEndpointMetadata(values, url, endpointId);
    stage = "connection_validation";
    const connectionConfig = createReadOnlyConnection(values, trustedEndpointHostname);

    stage = "postgres_connect";
    const client = new pg.Client(connectionConfig);
    const report = await runReadOnlyClient(client);

    console.log(JSON.stringify({
      branch: TEST_BRANCH_NAME,
      pinnedEndpointId: TEST_ENDPOINT_ID,
      ...report
    }, null, 2));
  } catch (error) {
    console.error(formatSafeDiagnostic(error, stage));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  verify().catch((error) => {
    console.error(formatSafeDiagnostic(error, "environment"));
    process.exitCode = 1;
  });
}
