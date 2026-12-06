import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  assertAllowedConnectionUrlParameters,
  assertPinnedBranchMetadata,
  assertPinnedDevelopmentEndpointHostname,
  assertPinnedEndpointMetadata,
  assertPinnedNeonMetadata,
  assertPinnedProjectMetadata,
  formatSafeDiagnostic,
  inspectDatabaseReadOnly,
  runReadOnlyClient,
  validateRequiredConfiguration,
  verifyNeonEndpointMetadata,
  verify
} from "../../scripts/verify-neon-test-connection.js";

const project = { id: "dry-unit-30442497", name: "worksphere-db" };
const branch = {
  id: "br-polished-wave-bib5pey4",
  project_id: "dry-unit-30442497",
  name: "worksphere-dev-test"
};
const endpoint = {
  id: "ep-long-cake-bi992cma",
  branch_id: "br-polished-wave-bib5pey4",
  host: "ep-long-cake-bi992cma.c-5.ap-southeast-1.aws.neon.tech",
  pooler_enabled: false
};
const values = {
  NEON_PROJECT_ID: project.id,
  WORKSPHERE_TEST_BRANCH_ID: branch.id,
  WORKSPHERE_TEST_EXPECTED_ENDPOINT_ID: endpoint.id,
  NEON_API_KEY: "mock-api-token"
};

function expectsDiagnostic(error, stage, category) {
  assert.equal(
    formatSafeDiagnostic(error),
    `Read-only Neon test verification failed. stage=${stage} category=${category}`
  );
  return true;
}

test("metadata response IDs and project/branch/endpoint associations must all match", () => {
  assert.equal(assertPinnedNeonMetadata(project, branch, endpoint), endpoint.host);
  assert.throws(() => assertPinnedProjectMetadata({ ...project, id: "dry-wrong" }), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=neon_metadata category=metadata_rejected");
    return true;
  });
  assert.throws(() => assertPinnedBranchMetadata({ ...branch, id: "br-wrong" }), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
  assert.throws(() => assertPinnedBranchMetadata({ ...branch, project_id: "dry-wrong" }), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
  assert.throws(() => assertPinnedEndpointMetadata({ ...endpoint, id: "ep-wrong" }), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
  assert.throws(() => assertPinnedEndpointMetadata({ ...endpoint, branch_id: "br-wrong" }), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
});

test("missing project, branch, or endpoint response IDs are rejected", () => {
  const { id: _projectId, ...missingProjectId } = project;
  const { id: _branchId, ...missingBranchId } = branch;
  const { id: _endpointId, ...missingEndpointId } = endpoint;
  assert.throws(() => assertPinnedProjectMetadata(missingProjectId), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
  assert.throws(() => assertPinnedBranchMetadata(missingBranchId), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
  assert.throws(() => assertPinnedEndpointMetadata(missingEndpointId), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
});

test("missing local configuration reports only the environment stage and allowlisted category", () => {
  assert.throws(() => validateRequiredConfiguration({}), (error) => {
    const diagnostic = formatSafeDiagnostic(error);
    assert.equal(diagnostic, "Read-only Neon test verification failed. stage=environment category=configuration_invalid");
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("metadata requests finish and validate before the verifier reaches client construction", async (t) => {
  const responses = [
    { project },
    { branch },
    { endpoint }
  ];
  const requestedUrls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requestedUrls.push(String(url));
    return new Response(JSON.stringify(responses[requestedUrls.length - 1]), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });

  const url = new URL(`postgresql://worksphere_app@${endpoint.host}:5432/neondb?sslmode=require`);
  const verifiedHost = await verifyNeonEndpointMetadata(values, url, endpoint.id);
  assert.equal(verifiedHost, endpoint.host);
  assert.equal(requestedUrls.length, 3);
  assert.ok(requestedUrls.every((requestUrl) => requestUrl.startsWith("https://console.neon.tech/api/v2/")));

  const source = await readFile(new URL("../../scripts/verify-neon-test-connection.js", import.meta.url), "utf8");
  const verifyBody = source.slice(source.indexOf("async function verify()"));
  assert.ok(verifyBody.indexOf("await verifyNeonEndpointMetadata") < verifyBody.indexOf("new pg.Client("));
});

test("metadata identity mismatches reject before later metadata calls", async (t) => {
  const requestedUrls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requestedUrls.push(String(url));
    return new Response(JSON.stringify({ project: { ...project, id: "dry-wrong" } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });
  const url = new URL(`postgresql://worksphere_app@${endpoint.host}/neondb`);
  await assert.rejects(verifyNeonEndpointMetadata(values, url, endpoint.id), (error) => expectsDiagnostic(error, "neon_metadata", "metadata_rejected"));
  assert.equal(requestedUrls.length, 1);
});

test("Neon metadata transport and rejected responses have distinct safe categories", async (t) => {
  const url = new URL(`postgresql://worksphere_app@${endpoint.host}/neondb`);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("secret metadata transport details"); });
  await assert.rejects(verifyNeonEndpointMetadata(values, url, endpoint.id), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=neon_metadata category=metadata_unavailable");
    assert.equal(error.message.includes("secret metadata"), false);
    assert.equal(error.cause, undefined);
    return true;
  });

  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 401 }));
  await assert.rejects(verifyNeonEndpointMetadata(values, url, endpoint.id), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=neon_metadata category=metadata_rejected");
    return true;
  });
});

test("complete development hostname pin rejects prefixes, suffixes, and pooler variants", () => {
  assert.equal(assertPinnedDevelopmentEndpointHostname(endpoint.host, endpoint), endpoint.host);
  for (const hostname of [
    "ep-long-cake-bi992cma.attacker.neon.tech",
    "ep-long-cake-bi992cma-pooler.c-5.ap-southeast-1.aws.neon.tech",
    "ep-long-cake-bi992cma-extra.c-5.ap-southeast-1.aws.neon.tech",
    "ep-production-identifier.c-5.ap-southeast-1.aws.neon.tech"
  ]) {
    assert.throws(() => assertPinnedDevelopmentEndpointHostname(hostname, endpoint), (error) => {
      const diagnostic = formatSafeDiagnostic(error);
      assert.ok(diagnostic.endsWith("category=connection_target_rejected"));
      return true;
    });
  }
  assert.throws(() => assertPinnedDevelopmentEndpointHostname(endpoint.host, {
    ...endpoint,
    pooler_enabled: true
  }));
});

test("strict channel-binding rejection precedes metadata and PostgreSQL activity on the verifier path", async (t) => {
  const connectionUrl = `postgresql://worksphere_app:mock-password@${endpoint.host}:5432/neondb?sslmode=require&channel_binding=require`;
  const expectedEnvPath = path.resolve(fileURLToPath(new URL("../../.env.test", import.meta.url)));
  let envReadCount = 0;
  let metadataCalls = 0;
  let clientConstructions = 0;
  const diagnostics = [];

  t.mock.method(fs, "readFile", async (filePath) => {
    envReadCount += 1;
    assert.equal(path.resolve(filePath), expectedEnvPath);
    return Buffer.from([
      `WORKSPHERE_NEON_TEST_DATABASE_URL=${connectionUrl}`,
      `WORKSPHERE_TEST_EXPECTED_ENDPOINT_ID=${endpoint.id}`,
      `WORKSPHERE_TEST_BRANCH_ID=${branch.id}`,
      `NEON_PROJECT_ID=${project.id}`,
      "NEON_API_KEY=mock-api-token"
    ].join("\n"));
  });
  t.mock.method(globalThis, "fetch", async () => {
    metadataCalls += 1;
    throw new Error("metadata fetch must not run");
  });
  t.mock.method(pg, "Client", function MockClient() {
    clientConstructions += 1;
  });
  t.mock.method(console, "error", (...args) => diagnostics.push(args.join(" ")));

  const priorExitCode = process.exitCode;
  try {
    process.exitCode = 0;
    await verify();
    assert.equal(envReadCount, 1);
    assert.equal(metadataCalls, 0);
    assert.equal(clientConstructions, 0);
    assert.deepEqual(diagnostics, [
      "Read-only Neon test verification failed. stage=connection_validation category=strict_channel_binding_unsupported"
    ]);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = priorExitCode;
  }
});

test("the supported URL contract accepts only sslmode=require", () => {
  assert.equal(
    assertAllowedConnectionUrlParameters(new URL(`postgresql://host/db?sslmode=require`)),
    undefined
  );
});

test("missing or incorrect SSL and channel-binding parameters are rejected", () => {
  for (const parameters of [
    "",
    "channel_binding=require",
    "sslmode=verify-full&channel_binding=require",
    "sslmode=disable&channel_binding=require",
    "sslmode=require&channel_binding=prefer",
    "sslmode=require&channel_binding=disable"
  ]) {
    assert.throws(
      () => assertAllowedConnectionUrlParameters(new URL(`postgresql://host/db?${parameters}`)),
      (error) => expectsDiagnostic(error, "connection_validation", "connection_target_rejected")
    );
  }
});

test("URL routing overrides, unknown parameters, and duplicate parameters are rejected", () => {
  for (const parameter of [
    "sslmode=require&channel_binding=require&host=other.example",
    "host=other.example",
    "hostaddr=127.0.0.1",
    "connectionString=postgresql://other/db",
    "options=-c%20role=other",
    "service=other",
    "servicefile=other.conf",
    "port=6543",
    "application_name=unexpected",
    "sslmode=require&sslmode=require&channel_binding=require",
    "sslmode=require&channel_binding=require&channel_binding=require"
  ]) {
    assert.throws(() => assertAllowedConnectionUrlParameters(new URL(`postgresql://host/db?${parameter}`)), (error) => expectsDiagnostic(error, "connection_validation", "connection_target_rejected"));
  }
});

function inspectionClient({ failAt, failRollback = false } = {}) {
  const statements = [];
  return {
    statements,
    async query(sql) {
      const statement = sql.trim();
      statements.push(statement);
      if (failAt && (statement === failAt || statement.includes(failAt))) {
        throw new Error("raw database details must stay private");
      }
      if (statement === "ROLLBACK" && failRollback) throw new Error("raw rollback details must stay private");
      if (statement.includes("current_database()")) {
        return { rows: [{ database_name: "neondb", role_name: "worksphere_app", schema_name: "public" }] };
      }
      if (statement.includes("information_schema.schemata")) return { rows: [{ schema_name: "public" }] };
      if (statement.includes("information_schema.tables")) return { rows: [] };
      if (statement.includes("to_regclass")) return { rows: [{ exists: false }] };
      return { rows: [] };
    }
  };
}

test("inspection returns only generic errors and attempts rollback after SELECT failures", async () => {
  const client = inspectionClient({ failAt: "information_schema.schemata" });
  await assert.rejects(inspectDatabaseReadOnly(client), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=inspection category=inspection_failed");
    assert.equal(error.cause, undefined);
    assert.equal(error.message.includes("raw database details"), false);
    return true;
  });
  assert.equal(client.statements[0], "BEGIN READ ONLY");
  assert.equal(client.statements.at(-1), "ROLLBACK");
});

test("BEGIN READ ONLY failure is sanitized and does not issue an unsafe follow-up query", async () => {
  const client = inspectionClient({ failAt: "BEGIN READ ONLY" });
  await assert.rejects(inspectDatabaseReadOnly(client), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=inspection category=inspection_failed");
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.deepEqual(client.statements, ["BEGIN READ ONLY"]);
});

test("rollback failures are sanitized without exposing a cause", async () => {
  const client = inspectionClient({ failRollback: true });
  await assert.rejects(inspectDatabaseReadOnly(client), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=rollback category=transaction_cleanup_failed");
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(client.statements.at(-1), "ROLLBACK");
});

test("client is closed after connect and inspection failures", async () => {
  let closedAfterConnectFailure = false;
  const connectFailureClient = {
    async connect() { throw new Error("raw connect error"); },
    async end() { closedAfterConnectFailure = true; }
  };
  await assert.rejects(runReadOnlyClient(connectFailureClient), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=postgres_connect category=authentication_or_network_failure");
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(closedAfterConnectFailure, true);

  const queryFailure = inspectionClient({ failAt: "information_schema.schemata" });
  let closedAfterInspectionFailure = false;
  const inspectFailureClient = {
    connect: async () => {},
    query: queryFailure.query.bind(queryFailure),
    async end() { closedAfterInspectionFailure = true; }
  };
  await assert.rejects(runReadOnlyClient(inspectFailureClient), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=inspection category=inspection_failed");
    return true;
  });
  assert.equal(closedAfterInspectionFailure, true);

  const rollbackFailure = inspectionClient({ failRollback: true });
  let closedAfterRollbackFailure = false;
  const rollbackFailureClient = {
    connect: async () => {},
    query: rollbackFailure.query.bind(rollbackFailure),
    async end() { closedAfterRollbackFailure = true; }
  };
  await assert.rejects(runReadOnlyClient(rollbackFailureClient), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=rollback category=transaction_cleanup_failed");
    return true;
  });
  assert.equal(closedAfterRollbackFailure, true);
});

test("client cleanup failures are sanitized", async () => {
  const client = inspectionClient();
  client.connect = async () => {};
  client.end = async () => { throw new Error("raw client shutdown detail"); };
  await assert.rejects(runReadOnlyClient(client), (error) => {
    assert.equal(formatSafeDiagnostic(error), "Read-only Neon test verification failed. stage=client_close category=client_cleanup_failed");
    assert.equal(error.cause, undefined);
    assert.equal(error.message.includes("raw client shutdown"), false);
    return true;
  });
});

test("unexpected errors report only a fallback stage and the unexpected category", () => {
  const diagnostic = formatSafeDiagnostic(new Error("password, host, SQL, and stack must not escape"), "neon_metadata");
  assert.equal(diagnostic, "Read-only Neon test verification failed. stage=neon_metadata category=unexpected_failure");
  assert.equal(diagnostic.includes("password"), false);
});
