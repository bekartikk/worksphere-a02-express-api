import test from "node:test";
import assert from "node:assert/strict";
import { resolveExpectedDatabaseIdentity, verifyDatabaseIdentity } from "../../src/db/destination-identity.js";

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
