import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveExpectedDatabaseIdentity, resolveExpectedRemoteDatabaseIdentity,
  verifyDatabaseIdentity, verifyRemoteDatabaseIdentity
} from "../../src/db/destination-identity.js";

const identity = {
  databaseName: "worksphere_local_test",
  roleName: "worksphere_migrator",
  serverAddress: "127.0.0.1",
  serverPort: 5432,
  localInstanceId: "22222222-2222-4222-8222-222222222222"
};

test("expected endpoint configuration requires an exact loopback IP and valid marker", () => {
  assert.equal(resolveExpectedDatabaseIdentity(identity).instanceMarker,
    "worksphere-local-instance:v1:22222222-2222-4222-8222-222222222222");
  assert.equal(resolveExpectedDatabaseIdentity({ ...identity, serverAddress: "::1" }).serverAddress, "::1");
  for (const changes of [
    { serverAddress: "db.example.test" }, { serverAddress: "198.51.100.9" },
    { serverPort: 0 }, { localInstanceId: "not-a-uuid" }, { roleName: "" }, { databaseName: " worksphere_local_test" }
  ]) assert.throws(() => resolveExpectedDatabaseIdentity({ ...identity, ...changes }));
});

test("connected PostgreSQL identity must match database, role, server endpoint, and marker", async () => {
  const expected = resolveExpectedDatabaseIdentity(identity);
  const actual = {
    database_name: expected.databaseName,
    role_name: expected.roleName,
    server_address: expected.serverAddress,
    server_port: expected.serverPort,
    instance_marker: expected.instanceMarker
  };
  let queryCount = 0;
  const client = { async query(sql) {
    queryCount++;
    assert.match(sql, /host\(pg_catalog\.inet_server_addr\(\)\) AS server_address/);
    assert.doesNotMatch(sql, /inet_server_addr\(\)::text/);
    assert.match(sql, /inet_server_port\(\)/);
    assert.match(sql, /shobj_description/);
    return { rows: [actual] };
  } };
  await verifyDatabaseIdentity(client, expected);
  assert.equal(queryCount, 1);

  for (const [field, value] of [
    ["database_name", "production"], ["role_name", "worksphere_app"],
    ["server_address", "198.51.100.9"], ["server_port", 6432],
    ["instance_marker", "worksphere-local-instance:v1:33333333-3333-4333-8333-333333333333"]
  ]) {
    await assert.rejects(verifyDatabaseIdentity({ async query() { return { rows: [{ ...actual, [field]: value }] }; } }, expected),
      /did not match the provisioned local target/);
  }
  await assert.rejects(verifyDatabaseIdentity({ async query() { return { rows: [] }; } }, expected),
    /did not match the provisioned local target/);
  await assert.rejects(verifyDatabaseIdentity({ async query() { return { rows: [{ ...actual, server_address: null, server_port: null, instance_marker: null }] }; } }, expected),
    /did not match the provisioned local target/);
});

test("unreadable destination identity fails closed", async () => {
  const expected = resolveExpectedDatabaseIdentity(identity);
  await assert.rejects(verifyDatabaseIdentity({ async query() { throw new Error("raw connection detail"); } }, expected), /raw connection detail/);
});

test("remote destination identity requires and exactly matches the provisioned target", async () => {
  const remoteExpected = resolveExpectedRemoteDatabaseIdentity({
    databaseName: "worksphere_remote_test",
    roleName: "worksphere_migrator",
    serverHostname: "ep-spring-sky-123456.us-east-2.aws.neon.tech",
    serverPort: 5432,
    remoteInstanceId: "33333333-3333-4333-8333-333333333333"
  });
  const remoteActual = {
    database_name: remoteExpected.databaseName,
    role_name: remoteExpected.roleName,
    server_port: remoteExpected.serverPort,
    instance_marker: remoteExpected.instanceMarker
  };
  await verifyRemoteDatabaseIdentity({ async query(sql) {
    assert.match(sql, /current_database\(\)/);
    assert.doesNotMatch(sql, /inet_server_addr/);
    return { rows: [remoteActual] };
  } }, remoteExpected);

  for (const [field, value] of [
    ["database_name", "another_database"],
    ["role_name", "worksphere_app"],
    ["server_port", 6432],
    ["instance_marker", "worksphere-remote-instance:v1:44444444-4444-4444-8444-444444444444"]
  ]) {
    await assert.rejects(
      verifyRemoteDatabaseIdentity({ async query() { return { rows: [{ ...remoteActual, [field]: value }] }; } }, remoteExpected),
      /did not match the provisioned remote target/
    );
  }
  await assert.rejects(
    verifyRemoteDatabaseIdentity({ async query() { return { rows: [] }; } }, remoteExpected),
    /did not match the provisioned remote target/
  );
  await assert.rejects(
    verifyRemoteDatabaseIdentity({ async query() { return { rows: [{ ...remoteActual, instance_marker: null }] }; } }, remoteExpected),
    /did not match the provisioned remote target/
  );
  assert.throws(() => resolveExpectedRemoteDatabaseIdentity({
    databaseName: "worksphere_remote_test",
    roleName: "worksphere_migrator",
    serverHostname: "",
    serverPort: 5432,
    remoteInstanceId: "33333333-3333-4333-8333-333333333333"
  }), /exact remote PostgreSQL hostname/);
  for (const serverHostname of [
    "EP-spring-sky-123456.us-east-2.aws.neon.tech",
    "ep-spring-sky-123456.us-east-2.aws.neon.tech.",
    "db.example.test:5432",
    "db.example.test/path",
    "bad..example.test",
    "127.0.0.1",
    "db.localhost"
  ]) {
    assert.throws(() => resolveExpectedRemoteDatabaseIdentity({
      databaseName: "worksphere_remote_test", roleName: "worksphere_migrator",
      serverHostname, serverPort: 5432,
      remoteInstanceId: "33333333-3333-4333-8333-333333333333"
    }), /exact remote PostgreSQL hostname/);
  }
  assert.throws(() => resolveExpectedRemoteDatabaseIdentity({
    databaseName: "worksphere_remote_test", roleName: "worksphere_migrator",
    serverHostname: "ep-spring-sky-123456-pooler.us-east-2.aws.neon.tech",
    serverPort: 5432, remoteInstanceId: "33333333-3333-4333-8333-333333333333"
  }), /pooled Neon endpoint/);
  assert.throws(() => resolveExpectedRemoteDatabaseIdentity({
    databaseName: "worksphere_remote_test", roleName: "worksphere_migrator",
    serverHostname: "localhost", serverPort: 5432,
    remoteInstanceId: "33333333-3333-4333-8333-333333333333"
  }), /exact remote PostgreSQL hostname/);
  assert.throws(() => resolveExpectedRemoteDatabaseIdentity({
    databaseName: "worksphere_remote_test", roleName: "worksphere_migrator",
    serverHostname: "ep-spring-sky-123456.us-east-2.aws.neon.tech", serverPort: 5432,
    remoteInstanceId: "invalid"
  }), /provisioned remote PostgreSQL instance identity/);
});
