import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import pg from "pg";
import * as migrationRunnerModule from "../../src/db/migration-runner.js";
import {
  checksumMigration, loadMigrations,
  resolveLoopbackDatabaseConfig, runMigrations, unwrapMigrationTransaction
} from "../../src/db/migration-runner.js";
import {
  cleanupMigrationArtifacts, createMigrationArtifactOwnership,
  resolveMigrationIntegrationTarget
} from "../migration-integration-safety.js";

const migrationsDirectory = fileURLToPath(new URL("../../../database/migrations/", import.meta.url));
const localLookup = async () => [{ address: "127.0.0.1", family: 4 }];
const { Pool } = pg;
const EXPECTED_DATABASE = "worksphere_runner_test";
const EXPECTED_ROLE = "worksphere_migrator";
const EXPECTED_SERVER_ADDRESS = "127.0.0.1";
const EXPECTED_SERVER_PORT = 5432;
const EXPECTED_LOCAL_INSTANCE_ID = "22222222-2222-4222-8222-222222222222";
const originalExpectedDatabase = process.env.WORKSPHERE_EXPECTED_DATABASE;
const originalExpectedRole = process.env.WORKSPHERE_EXPECTED_MIGRATION_ROLE;
const originalExpectedServerAddress = process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS;
const originalExpectedServerPort = process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT;
const originalExpectedInstanceId = process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID;

beforeEach(() => {
  process.env.WORKSPHERE_EXPECTED_DATABASE = EXPECTED_DATABASE;
  process.env.WORKSPHERE_EXPECTED_MIGRATION_ROLE = EXPECTED_ROLE;
  process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS = EXPECTED_SERVER_ADDRESS;
  process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT = String(EXPECTED_SERVER_PORT);
  process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID = EXPECTED_LOCAL_INSTANCE_ID;
});

afterEach(() => {
  if (originalExpectedDatabase === undefined) delete process.env.WORKSPHERE_EXPECTED_DATABASE;
  else process.env.WORKSPHERE_EXPECTED_DATABASE = originalExpectedDatabase;
  if (originalExpectedRole === undefined) delete process.env.WORKSPHERE_EXPECTED_MIGRATION_ROLE;
  else process.env.WORKSPHERE_EXPECTED_MIGRATION_ROLE = originalExpectedRole;
  if (originalExpectedServerAddress === undefined) delete process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS;
  else process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS = originalExpectedServerAddress;
  if (originalExpectedServerPort === undefined) delete process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT;
  else process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT = originalExpectedServerPort;
  if (originalExpectedInstanceId === undefined) delete process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID;
  else process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID = originalExpectedInstanceId;
});

class FakePool {
  constructor({ history = [], historyTable = false, historySchema = historyTable, legacySchema = false, artifacts = false, userSessionsArtifact = false, failAt = null, databaseName = EXPECTED_DATABASE, roleName = EXPECTED_ROLE, roleAttributes = {}, receivedRoleMembership = false, grantedRoleMembership = false, serverAddress = EXPECTED_SERVER_ADDRESS, serverPort = EXPECTED_SERVER_PORT, instanceMarker = `worksphere-local-instance:v1:${EXPECTED_LOCAL_INSTANCE_ID}` } = {}) {
    this.history = structuredClone(history);
    this.historyTable = historyTable;
    this.historySchema = historySchema;
    this.historySchemaOid = "1001";
    this.historyTableOid = "1002";
    this.legacySchema = legacySchema;
    this.artifacts = artifacts;
    this.userSessionsArtifact = userSessionsArtifact;
    this.failAt = failAt;
    this.databaseName = databaseName;
    this.roleName = roleName;
    this.roleAttributes = { rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false, rolreplication: false, ...roleAttributes };
    this.receivedRoleMembership = receivedRoleMembership;
    this.grantedRoleMembership = grantedRoleMembership;
    this.serverAddress = serverAddress;
    this.serverPort = serverPort;
    this.instanceMarker = instanceMarker;
    this.commitCount = 0;
    this.calls = [];
    this.migrationBodies = 0;
    this.userSessionsMigrations = [];
    this.userSessionsTable = false;
    this.currentMigrationVersion = null;
    this.releases = [];
    this.ended = 0;
  }
  async connect() {
    const pool = this;
    let snapshot;
    return {
      async query(query, params = []) {
        const sql = String(query).trim();
        pool.calls.push({ sql, params });
        if (pool.failAt === sql || pool.failAt === "INSERT" && sql.startsWith("INSERT INTO worksphere_meta.schema_migrations")) throw new Error(`simulated ${pool.failAt} failure`);
        if (pool.failAt === "ROLE_MEMBERSHIP_QUERY" && sql.includes("FROM pg_catalog.pg_auth_members AS membership")) throw new Error("simulated role membership query failure");
        if (sql.includes("inet_server_addr()")) {
          return { rows: [{ database_name: pool.databaseName, role_name: pool.roleName, server_address: pool.serverAddress, server_port: pool.serverPort, instance_marker: pool.instanceMarker }] };
        }
        if (sql.includes("FROM pg_catalog.pg_roles AS role")) {
          return { rows: [{ role_name: pool.roleName, ...pool.roleAttributes }] };
        }
        if (sql.includes("FROM pg_catalog.pg_auth_members AS membership")) {
          return { rows: [{ has_received_memberships: pool.receivedRoleMembership, has_granted_memberships: pool.grantedRoleMembership }] };
        }
        if (sql.includes("namespace.oid::text AS schema_oid")) {
          return { rowCount: 1, rows: [{ schema_oid: pool.historySchemaOid, table_oid: pool.historyTableOid }] };
        }
        if (sql.startsWith("SELECT pg_advisory_lock")) return { rows: [] };
        if (sql.startsWith("SELECT pg_advisory_unlock")) return { rows: [{ pg_advisory_unlock: true }] };
        if (sql.includes("pg_catalog.to_regnamespace($1)")) return { rows: [{ history_schema: pool.historySchema ? "worksphere_meta" : null, history_table: pool.historyTable ? "worksphere_meta.schema_migrations" : null }] };
        if (sql.includes("to_regclass('public.user_sessions')")) {
          return { rows: [{ found: pool.userSessionsArtifact || (pool.legacySchema && sql.includes("FROM pg_class AS relation")) }] };
        }
        if (sql.includes("FROM pg_class AS relation")) return { rows: [{ found: pool.legacySchema }] };
        if (sql.includes("FROM pg_policies")) return { rows: [{ found: pool.artifacts }] };
        if (sql === "BEGIN") { snapshot = { history: structuredClone(pool.history), historyTable: pool.historyTable, historySchema: pool.historySchema, bodies: pool.migrationBodies, userSessionsTable: pool.userSessionsTable }; return { rows: [] }; }
        if (sql === "ROLLBACK") { if (snapshot) Object.assign(pool, { history: snapshot.history, historyTable: snapshot.historyTable, historySchema: snapshot.historySchema, migrationBodies: snapshot.bodies, userSessionsTable: snapshot.userSessionsTable }); return { rows: [] }; }
        if (sql === "COMMIT") {
          pool.commitCount++;
          if ((pool.failAt === "COMMIT_AMBIGUOUS" && pool.commitCount === 2) ||
              (pool.failAt === "COMMIT_AMBIGUOUS_0003" && pool.currentMigrationVersion === "0003")) {
            // Simulate PostgreSQL committing successfully while the client loses the response.
            snapshot = undefined;
            pool.failAt = null;
            throw new Error("simulated lost COMMIT response after commit");
          }
          pool.currentMigrationVersion = null;
          return { rows: [] };
        }
        if (sql.startsWith("CREATE SCHEMA worksphere_meta")) { pool.historySchema = true; return { rows: [] }; }
        if (sql.startsWith("CREATE TABLE worksphere_meta.schema_migrations")) { pool.historyTable = true; return { rows: [] }; }
        if (sql.startsWith("SELECT version, name, checksum")) return { rows: structuredClone(pool.history) };
        if (sql.startsWith("INSERT INTO worksphere_meta.schema_migrations")) { pool.history.push({ version: params[0], name: params[1], checksum: params[2] }); return { rows: [] }; }
        if (sql.includes("CREATE TYPE membership_role")) { pool.currentMigrationVersion = "0001"; pool.migrationBodies++; }
        if (sql.includes("CREATE POLICY memberships_read_scope")) { pool.currentMigrationVersion = "0002"; pool.migrationBodies++; }
        if (sql.includes("CREATE TABLE public.user_sessions")) {
          pool.currentMigrationVersion = "0003";
          pool.userSessionsTable = true;
          pool.userSessionsMigrations.push(sql);
        }
        return { rows: [] };
      },
      release(error) { pool.releases.push(error ?? null); }
    };
  }
  async end() { this.ended++; }
}

function useFakePool(t, fake) {
  t.mock.method(Pool.prototype, "connect", () => fake.connect());
  t.mock.method(Pool.prototype, "end", () => fake.end());
  return runMigrations;
}

test("SHA-256 checksums are stable", () => {
  assert.match(checksumMigration("SELECT 1;"), /^[a-f0-9]{64}$/);
  assert.equal(checksumMigration("same"), checksumMigration("same"));
  assert.notEqual(checksumMigration("same"), checksumMigration("changed"));
});

test("supported outer migration transaction is removed and unpaired statements rejected", () => {
  assert.match(unwrapMigrationTransaction("-- header\nBEGIN;\nCREATE TABLE sample(id int);\nCOMMIT;"), /CREATE TABLE sample/);
  assert.throws(() => unwrapMigrationTransaction("BEGIN; SELECT 1;"), /both supported outer/);
});

test("transaction-control statements embedded in migrations are rejected", () => {
  const unsafeStatements = [
    "COMMIT;", "BEGIN;", "ROLLBACK;", "END;", "ABORT;",
    "START TRANSACTION;", "SAVEPOINT s;", "RELEASE SAVEPOINT s;",
    "PREPARE TRANSACTION 'x';", "COMMIT PREPARED 'x';",
    "ROLLBACK TO SAVEPOINT s;", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
    "SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE;"
  ];
  for (const statement of unsafeStatements) {
    assert.throws(
      () => unwrapMigrationTransaction(`CREATE TABLE sample(id int); ${statement} SELECT 1;`),
      /transaction-control statements|both supported outer/
    );
  }
  assert.throws(
    () => unwrapMigrationTransaction("BEGIN; CREATE TABLE sample(id int); COMMIT; SELECT 1;"),
    /transaction-control statements|both supported outer/
  );
});

test("transaction keywords inside comments, quoted text, and dollar bodies are ignored", () => {
  const safeSql = `
    -- COMMIT; BEGIN; ROLLBACK;
    /* COMMIT; /* nested BEGIN; */ ROLLBACK; */
    SELECT 'COMMIT; BEGIN; ROLLBACK;';
    SELECT $$COMMIT; BEGIN; ROLLBACK;$$;
    SELECT $body$COMMIT; BEGIN; ROLLBACK;$body$;
    SELECT $тело$COMMIT; BEGIN; ROLLBACK;$тело$;
    SELECT "COMMIT" FROM sample;
  `;
  assert.equal(unwrapMigrationTransaction(safeSql), safeSql);
});

test("existing numbered migrations retain their supported outer wrappers", async () => {
  const migrations = await loadMigrations(migrationsDirectory);
  for (const migration of migrations) {
    assert.doesNotThrow(() => unwrapMigrationTransaction(migration.sql), migration.name);
  }
});

test("advisory-lock key is private and the runner uses the fixed key", async (t) => {
  assert.equal(Object.hasOwn(migrationRunnerModule, "MIGRATION_LOCK_KEYS"), false);
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } });
  for (const call of fake.calls.filter(({ sql }) => sql.startsWith("SELECT pg_advisory_lock") || sql.startsWith("SELECT pg_advisory_unlock"))) {
    assert.deepEqual(call.params, [1464421964, 1]);
  }
});

test("effective connection parser accepts loopback forms and pins localhost", async () => {
  for (const value of ["postgres://u:p@localhost/db", "postgres://u:p@127.0.0.1/db", "postgres://u:p@[::1]/db"]) {
    const config = await resolveLoopbackDatabaseConfig(value, { lookup: localLookup });
    assert.ok(["127.0.0.1", "::1"].includes(config.host));
    assert.equal(config.connectionString, undefined);
    assert.equal(Object.isFrozen(config), true);
  }
  const pinned = await resolveLoopbackDatabaseConfig("postgres://u:p@localhost/db", { lookup: localLookup });
  assert.throws(() => { pinned.host = "db.example.com"; }, TypeError);
});

test("migration connection pins public search_path despite URL options", async () => {
  const config = await resolveLoopbackDatabaseConfig(
    "postgres://u:p@localhost/db?options=-c%20search_path%3Dattacker",
    { lookup: localLookup }
  );
  assert.equal(config.options, "-c search_path=public");
});

test("remote DNS names, public IPs, and host-routing overrides are rejected", async () => {
  for (const value of [
    "postgres://u:p@db.example.com/db", "postgres://u:p@192.0.2.10/db",
    "postgres://u:p@localhost/db?host=db.example.com", "postgres://u:p@localhost/db?host=127.0.0.1",
    "postgres://u:p@localhost/db?hostaddr=127.0.0.1"
  ]) await assert.rejects(resolveLoopbackDatabaseConfig(value, { lookup: localLookup }));
});

test("localhost DNS must resolve exclusively to loopback", async () => {
  await assert.rejects(resolveLoopbackDatabaseConfig("postgres://localhost/db", {
    lookup: async () => [{ address: "127.0.0.1", family: 4 }, { address: "203.0.113.4", family: 4 }]
  }), /exclusively to loopback/);
  await assert.rejects(resolveLoopbackDatabaseConfig("not a url"));
});

test("production runner rejects pool and connection configuration injection", async () => {
  let connects = 0;
  const fakePool = { connect() { connects++; } };
  await assert.rejects(runMigrations({ connectionString: "postgres://localhost/db", migrationsDirectory, pool: fakePool }), /injection/);
  await assert.rejects(runMigrations({ connectionString: "postgres://localhost/db", migrationsDirectory, createPool: () => fakePool }), /injection/);
  await assert.rejects(runMigrations({ connectionString: "postgres://localhost/db", migrationsDirectory, connectionConfig: { host: "remote.example" } }), /injection/);
  await assert.rejects(runMigrations({ connectionString: "postgres://localhost/db", migrationsDirectory, expectedDatabase: "worksphere_runner_test" }), /expected-target injection/);
  await assert.rejects(runMigrations({ connectionString: "postgres://localhost/db", migrationsDirectory, expectedRole: "worksphere_migrator_test" }), /expected-target injection/);
  await assert.rejects(runMigrations({ connectionString: "postgres://host.example/db", migrationsDirectory }), /loopback/);
  assert.equal(connects, 0);
});

test("runner verifies the expected database and role before migration work", async (t) => {
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  const result = await runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } });
  assert.equal(result.applied.length, 8);
  assert.match(fake.calls[0].sql, /current_database\(\).*inet_server_addr\(\).*shobj_description/s);
  const roleCheckIndex = fake.calls.findIndex(({ sql }) => sql.includes("FROM pg_catalog.pg_roles AS role"));
  assert.ok(roleCheckIndex > 0);
  assert.ok(roleCheckIndex < fake.calls.findIndex(({ sql }) => sql.startsWith("SELECT pg_advisory_lock")));
  assert.ok(roleCheckIndex < fake.calls.findIndex(({ sql }) => sql.startsWith("CREATE SCHEMA")));
  assert.ok(fake.calls.findIndex(({ sql }) => sql.startsWith("SELECT pg_advisory_lock")) > 0);
  assert.ok(fake.calls.findIndex(({ sql }) => sql.startsWith("CREATE SCHEMA")) > 0);
});

test("wrong connected database fails before lock, history, or migration SQL", async (t) => {
  const fake = new FakePool({ databaseName: "another_local_database" });
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Could not verify the provisioned local PostgreSQL destination and migration role/
  );
  assert.equal(fake.calls.length, 1);
  assert.match(fake.calls[0].sql, /inet_server_addr\(\)/);
  assert.equal(fake.migrationBodies, 0);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("CREATE SCHEMA") || sql.startsWith("INSERT INTO worksphere_meta.schema_migrations")), false);
  assert.equal(fake.releases.length, 1);
  assert.match(fake.releases[0].message, /discard/);
});

test("wrong connected role fails before lock, history, or migration SQL", async (t) => {
  const fake = new FakePool({ roleName: "another_local_role" });
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Could not verify the provisioned local PostgreSQL destination and migration role/
  );
  assert.equal(fake.calls.length, 1);
  assert.match(fake.calls[0].sql, /inet_server_addr\(\)/);
  assert.equal(fake.migrationBodies, 0);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("CREATE SCHEMA") || sql.startsWith("INSERT INTO worksphere_meta.schema_migrations")), false);
  assert.equal(fake.releases.length, 1);
  assert.match(fake.releases[0].message, /discard/);
});

test("remote server endpoint fails before lock, history, or migration SQL", async (t) => {
  const fake = new FakePool({ serverAddress: "198.51.100.20" });
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Could not verify the provisioned local PostgreSQL destination and migration role/
  );
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.migrationBodies, 0);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("SELECT pg_advisory_lock") || sql.startsWith("CREATE SCHEMA")), false);
  assert.match(fake.releases[0].message, /discard/);
});

test("a missing or mismatched provisioned instance marker fails before migration work", async (t) => {
  const fake = new FakePool({ instanceMarker: "worksphere-local-instance:v1:33333333-3333-4333-8333-333333333333" });
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Could not verify the provisioned local PostgreSQL destination and migration role/
  );
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.migrationBodies, 0);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("CREATE SCHEMA") || sql.startsWith("SELECT pg_advisory_lock")), false);
});

test("missing expected database fails before creating a connection", async (t) => {
  delete process.env.WORKSPHERE_EXPECTED_DATABASE;
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Set WORKSPHERE_EXPECTED_DATABASE/
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.releases.length, 0);
});

test("missing expected role fails before creating a connection", async (t) => {
  delete process.env.WORKSPHERE_EXPECTED_MIGRATION_ROLE;
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Set WORKSPHERE_EXPECTED_MIGRATION_ROLE/
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.releases.length, 0);
});

test("missing local endpoint identity values fail before creating a connection", async (t) => {
  delete process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID;
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /provisioned local PostgreSQL instance identity/
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.releases.length, 0);
});

test("configured expected role cannot override exact worksphere_migrator restriction", async (t) => {
  let connects = 0;
  t.mock.method(Pool.prototype, "connect", () => { connects++; throw new Error("must not connect"); });
  for (const role of ["postgres", "worksphere_app", "worksphere_authn", "another_role"]) {
    process.env.WORKSPHERE_EXPECTED_MIGRATION_ROLE = role;
    await assert.rejects(
      runMigrations({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory }),
      /must be exactly worksphere_migrator/
    );
  }
  assert.equal(connects, 0);
});

test("restricted migration role attributes are checked before lock, history, or any migration version", async (t) => {
  for (const attribute of ["rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolinherit", "rolreplication", "rolcanlogin"]) {
    const fake = new FakePool({ roleAttributes: { [attribute]: attribute === "rolcanlogin" ? false : true } });
    const runner = useFakePool(t, fake);
    await assert.rejects(
      runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
      /destination and migration role/
    );
    assert.equal(fake.calls.some(({ sql }) => sql.startsWith("SELECT pg_advisory_lock") || sql.startsWith("CREATE SCHEMA") || sql.startsWith("INSERT INTO worksphere_meta.schema_migrations") || sql.includes("CREATE TYPE membership_role") || sql.includes("CREATE TABLE public.user_sessions")), false, `${attribute} must fail before migration work`);
    assert.equal(fake.releases.length, 1);
    assert.match(fake.releases[0].message, /discard/);
  }
});

test("migration role memberships in either direction stop before migration work", async (t) => {
  for (const membership of ["receivedRoleMembership", "grantedRoleMembership"]) {
    const fake = new FakePool({ [membership]: true });
    const runner = useFakePool(t, fake);
    await assert.rejects(
      runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
      /worksphere_migrator has unexpected role memberships/
    );
    const membershipCheck = fake.calls.find(({ sql }) => sql.includes("FROM pg_catalog.pg_auth_members AS membership"));
    assert.ok(membershipCheck, "the preflight inspects pg_auth_members");
    assert.match(membershipCheck.sql, /membership\.member/);
    assert.match(membershipCheck.sql, /membership\.roleid/);
    assert.deepEqual(membershipCheck.params, ["worksphere_migrator"]);
    assert.equal(fake.calls.some(({ sql }) => sql.startsWith("SELECT pg_advisory_lock") || sql.startsWith("CREATE SCHEMA") || sql.startsWith("CREATE TABLE IF NOT EXISTS worksphere_meta.schema_migrations") || sql.startsWith("INSERT INTO worksphere_meta.schema_migrations") || sql.includes("CREATE TYPE membership_role") || sql.includes("CREATE TABLE public.user_sessions")), false, `${membership} must fail before migration work`);
    assert.equal(fake.releases.length, 1);
    assert.match(fake.releases[0].message, /discard/);
  }
});

test("migration role membership query errors fail closed before migration work", async (t) => {
  const fake = new FakePool({ failAt: "ROLE_MEMBERSHIP_QUERY" });
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Could not verify worksphere_migrator role memberships/
  );
  assert.equal(fake.calls.some(({ sql }) => sql.includes("FROM pg_catalog.pg_auth_members AS membership")), true);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("SELECT pg_advisory_lock") || sql.startsWith("CREATE SCHEMA") || sql.startsWith("CREATE TABLE IF NOT EXISTS worksphere_meta.schema_migrations") || sql.startsWith("INSERT INTO worksphere_meta.schema_migrations") || sql.includes("CREATE TYPE membership_role") || sql.includes("CREATE TABLE public.user_sessions")), false);
  assert.equal(fake.releases.length, 1);
  assert.match(fake.releases[0].message, /discard/);
});

test("numbered migrations load in order without modifying existing migrations", async () => {
  const migrations = await loadMigrations(migrationsDirectory);
  assert.deepEqual(migrations.map(({ name }) => name), [
    "0001_identity_and_tenants.sql",
    "0002_membership_access_policies.sql",
    "0003_global_user_sessions.sql",
    "0004_secure_runtime_access.sql",
    "0005_organization_discovery_platform_admin.sql",
    "0006_task_management.sql",
    "0007_organization_invitations_and_teams.sql",
    "0008_fix_accept_invitation_returning.sql"
  ]);
  for (const migration of migrations) assert.doesNotThrow(() => unwrapMigrationTransaction(migration.sql), migration.name);
  assert.match(migrations[2].sql, /CREATE TABLE public\.user_sessions/);
  assert.match(migrations[2].sql, /REFERENCES public\.users\(id\)/);
  assert.match(migrations[2].sql, /CREATE INDEX user_sessions_user_active_idx\s+ON public\.user_sessions/);
  assert.match(migrations[2].sql, /CREATE INDEX user_sessions_user_id_idx\s+ON public\.user_sessions/);
  assert.match(migrations[2].sql, /CREATE INDEX user_sessions_expiry_idx\s+ON public\.user_sessions/);
});

test("user session migration has constrained token digests and active-session indexes", async () => {
  const migrations = await loadMigrations(migrationsDirectory);
  const migration = migrations.find(({ version }) => version === "0003");
  assert.ok(migration);
  assert.match(migration.sql, /CREATE TABLE public\.user_sessions\s*\(/);
  assert.match(migration.sql, /user_id UUID NOT NULL REFERENCES public\.users\(id\) ON DELETE CASCADE/);
  assert.match(migration.sql, /token_hash BYTEA NOT NULL/);
  assert.match(migration.sql, /UNIQUE \(token_hash\)/);
  assert.match(migration.sql, /octet_length\(token_hash\) = 32/);
  assert.match(migration.sql, /expires_at > created_at/);
  assert.match(migration.sql, /revoked_at IS NULL OR revoked_at >= created_at/);
  assert.match(migration.sql, /CREATE INDEX user_sessions_user_active_idx\s+ON public\.user_sessions\(user_id, expires_at\)\s+WHERE revoked_at IS NULL/);
  assert.match(migration.sql, /CREATE INDEX user_sessions_user_id_idx\s+ON public\.user_sessions\(user_id\)/);
  assert.match(migration.sql, /CREATE INDEX user_sessions_expiry_idx\s+ON public\.user_sessions\(expires_at\)\s+WHERE revoked_at IS NULL/);
  assert.match(migration.sql, /Revoked and expired rows remain until a later cleanup policy is introduced/);
  assert.doesNotMatch(migration.sql, /current_setting\(|set_config\(|CREATE POLICY|ROW LEVEL SECURITY/i);
});

test("applies migrations and skips matching history on rerun", async (t) => {
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  const options = { connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } };
  const first = await runner(options);
  const second = await runner(options);
  assert.equal(first.applied.length, 8);
  assert.equal(second.skipped.length, 8);
  assert.equal(fake.history.length, 8);
  assert.ok(fake.calls.some(({ sql }) => sql.includes("CREATE TABLE worksphere_auth.platform_admin_grants")));
  assert.equal(fake.userSessionsMigrations.length, 1);
  assert.match(fake.userSessionsMigrations[0], /CREATE TABLE public\.user_sessions/);
  assert.match(fake.userSessionsMigrations[0], /CREATE INDEX user_sessions_expiry_idx\s+ON public\.user_sessions/);
  assert.equal(fake.calls.filter(({ sql }) => sql.startsWith("SELECT pg_advisory_lock")).length, 2);
  assert.equal(fake.calls.filter(({ sql }) => sql.startsWith("SELECT pg_advisory_unlock")).length, 2);
  assert.equal(fake.ended, 2);
});

test("migration 0006 SQL and its history record share the runner-owned transaction", async (t) => {
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } });
  const migrationSqlIndex = fake.calls.findIndex(({ sql }) => sql.includes("CREATE TABLE public.projects"));
  const historyInsertIndex = fake.calls.findIndex(({ sql, params }) =>
    sql.startsWith("INSERT INTO worksphere_meta.schema_migrations") && params[0] === "0006");
  const transactionBeginIndex = fake.calls.map(({ sql }, index) => sql === "BEGIN" && index < migrationSqlIndex ? index : -1)
    .filter((index) => index >= 0).at(-1);
  const transactionCommitIndex = fake.calls.findIndex(({ sql }, index) => sql === "COMMIT" && index > historyInsertIndex);
  assert.ok(transactionBeginIndex >= 0 && transactionBeginIndex < migrationSqlIndex);
  assert.ok(migrationSqlIndex < historyInsertIndex);
  assert.ok(historyInsertIndex < transactionCommitIndex);
  assert.doesNotMatch(fake.calls[migrationSqlIndex].sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(fake.calls[migrationSqlIndex].sql, /\n\s*COMMIT\s*;\s*$/i);
});


test("migration 0007 SQL and its history record share the runner-owned transaction", async (t) => {
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } });
  const migrationSqlIndex = fake.calls.findIndex(({ sql }) => sql.includes("CREATE TABLE public.organization_invitations"));
  const historyInsertIndex = fake.calls.findIndex(({ sql, params }) =>
    sql.startsWith("INSERT INTO worksphere_meta.schema_migrations") && params[0] === "0007");
  const transactionBeginIndex = fake.calls.map(({ sql }, index) => sql === "BEGIN" && index < migrationSqlIndex ? index : -1)
    .filter((index) => index >= 0).at(-1);
  const transactionCommitIndex = fake.calls.findIndex(({ sql }, index) => sql === "COMMIT" && index > historyInsertIndex);
  assert.ok(transactionBeginIndex >= 0 && transactionBeginIndex < migrationSqlIndex);
  assert.ok(migrationSqlIndex < historyInsertIndex);
  assert.ok(historyInsertIndex < transactionCommitIndex);
  assert.doesNotMatch(fake.calls[migrationSqlIndex].sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(fake.calls[migrationSqlIndex].sql, /\n\s*COMMIT\s*;\s*$/i);
});
test("checksum mismatch stops before running migration SQL", async (t) => {
  const fake = new FakePool({ historyTable: true, history: [{ version: "0001", name: "0001_identity_and_tenants.sql", checksum: "wrong" }] });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } }), /Checksum mismatch/);
  assert.equal(fake.migrationBodies, 0);
});

test("failed advisory-lock acquisition releases and discards its client", async (t) => {
  const fake = new FakePool({ failAt: "SELECT pg_advisory_lock($1, $2)" });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } }), /simulated/);
  assert.match(fake.releases[0].message, /discard/);
  assert.equal(fake.ended, 1);
});

test("failed history insert rolls back migration and ledger row", async (t) => {
  const fake = new FakePool({ failAt: "INSERT" });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } }), /simulated/);
  assert.equal(fake.history.length, 0);
  assert.ok(fake.calls.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(fake.releases[0], null);
});

test("ambiguous COMMIT fails the run, discards the client, and later detects committed history", async (t) => {
  const fake = new FakePool({ failAt: "COMMIT_AMBIGUOUS" });
  const runner = useFakePool(t, fake);
  const options = { connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } };
  await assert.rejects(runner(options), /lost COMMIT response/);
  assert.equal(fake.history.length, 1, "the fake database persisted the migration and history row");
  assert.match(fake.releases[0].message, /discard/);
  assert.equal(fake.migrationBodies, 1);

  const later = await runner(options);
  assert.deepEqual(later.applied, ["0002_membership_access_policies.sql", "0003_global_user_sessions.sql", "0004_secure_runtime_access.sql", "0005_organization_discovery_platform_admin.sql", "0006_task_management.sql", "0007_organization_invitations_and_teams.sql", "0008_fix_accept_invitation_returning.sql"]);
  assert.ok(later.skipped.includes("0001_identity_and_tenants.sql"));
  assert.equal(fake.migrationBodies, 2, "the committed first migration was not replayed");
  assert.equal(fake.history.length, 8);
});

test("refuses to replay an existing user_sessions table without migration history", async (t) => {
  const fake = new FakePool({ userSessionsArtifact: true });
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } }),
    /Refusing to replay legacy migrations/
  );
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("CREATE SCHEMA")), false);
  assert.ok(fake.calls.some(({ sql }) => sql.includes("to_regclass('public.user_sessions')")));
});

test("refuses a user_sessions table that exists without its 0003 ledger record", async (t) => {
  const earlierMigrations = (await loadMigrations(migrationsDirectory)).slice(0, 2);
  const history = earlierMigrations.map(({ version, name, checksum }) => ({ version, name, checksum }));
  const fake = new FakePool({ historyTable: true, history, userSessionsArtifact: true });
  const runner = useFakePool(t, fake);

  await assert.rejects(
    runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } }),
    /Artifacts for 0003_global_user_sessions\.sql already exist/
  );
  assert.equal(fake.migrationBodies, 0);
  assert.ok(fake.calls.some(({ sql }) => sql.includes("to_regclass('public.user_sessions')")));
});

test("ambiguous COMMIT of migration 0003 is not replayed on a later run", async (t) => {
  const fake = new FakePool({ failAt: "COMMIT_AMBIGUOUS_0003" });
  const runner = useFakePool(t, fake);
  const options = { connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } };

  await assert.rejects(runner(options), /lost COMMIT response/);
  assert.equal(fake.history.length, 3);
  assert.equal(fake.userSessionsTable, true, "the fake database persisted migration 0003 DDL");
  assert.ok(fake.history.some(({ version }) => version === "0003"));
  assert.match(fake.releases.at(-1).message, /discard/);
  assert.equal(fake.userSessionsMigrations.length, 1);

  const later = await runner(options);
  assert.deepEqual(later.applied, ["0004_secure_runtime_access.sql", "0005_organization_discovery_platform_admin.sql", "0006_task_management.sql", "0007_organization_invitations_and_teams.sql", "0008_fix_accept_invitation_returning.sql"]);
  assert.deepEqual(later.skipped, [
    "0001_identity_and_tenants.sql",
    "0002_membership_access_policies.sql",
    "0003_global_user_sessions.sql"
  ]);
  assert.equal(fake.userSessionsMigrations.length, 1);
});

test("refuses legacy schema before creating migration history", async (t) => {
  const fake = new FakePool({ legacySchema: true });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } }), /Refusing to replay legacy migrations/);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("CREATE SCHEMA")), false);
});

test("legacy artifact detection query checks catalogs outside public schema", async (t) => {
  const fake = new FakePool({ legacySchema: true });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } }), /Refusing to replay/);
  const detection = fake.calls.find(({ sql }) => sql.includes("FROM pg_class AS relation"));
  assert.match(detection.sql, /pg_type/);
  assert.doesNotMatch(detection.sql, /schemaname\s*=\s*'public'/);
});

test("history insert SQL parameterizes migration values", async (t) => {
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await runner({ connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } });
  const insert = fake.calls.find(({ sql }) => sql.startsWith("INSERT INTO worksphere_meta.schema_migrations"));
  assert.match(insert.sql, /VALUES \(\$1, \$2, \$3\)/);
  assert.equal(insert.params.length, 3);
});

test("migration integration target rejects worksphere_local_test before resolving or connecting", async () => {
  let resolverCalls = 0;
  await assert.rejects(resolveMigrationIntegrationTarget("postgres://localhost/worksphere_local_test", {
    source: {
      WORKSPHERE_EXPECTED_DATABASE: "worksphere_local_test",
      WORKSPHERE_EXPECTED_MIGRATION_ROLE: "worksphere_migrator"
    },
    resolveConfig: async () => { resolverCalls++; throw new Error("must not resolve a forbidden target"); }
  }), /reserved for application integration tests/);
  assert.equal(resolverCalls, 0);
});

test("migration integration target requires exact database and migrator role before connecting", async () => {
  const source = {
    WORKSPHERE_EXPECTED_DATABASE: "worksphere_migration_test_20261201",
    WORKSPHERE_EXPECTED_MIGRATION_ROLE: "worksphere_migrator",
    WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS: EXPECTED_SERVER_ADDRESS,
    WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT: String(EXPECTED_SERVER_PORT),
    WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID: EXPECTED_LOCAL_INSTANCE_ID
  };
  await assert.rejects(resolveMigrationIntegrationTarget("postgres://localhost/another_database", {
    source, resolveConfig: async () => ({ database: "another_database" })
  }), /does not match WORKSPHERE_EXPECTED_DATABASE/);
  await assert.rejects(resolveMigrationIntegrationTarget("postgres://localhost/worksphere_migration_test_20261201", {
    source: { ...source, WORKSPHERE_EXPECTED_MIGRATION_ROLE: "postgres" },
    resolveConfig: async () => ({ database: source.WORKSPHERE_EXPECTED_DATABASE })
  }), /must be exactly worksphere_migrator/);
  await assert.rejects(resolveMigrationIntegrationTarget("postgres://localhost/worksphere_migration_test_20261201", {
    source: { ...source, WORKSPHERE_EXPECTED_DATABASE: undefined },
    resolveConfig: async () => ({ database: source.WORKSPHERE_EXPECTED_DATABASE })
  }), /WORKSPHERE_EXPECTED_DATABASE is required/);
});

test("migration integration target uses the validated PostgreSQL parser and returns expected identity", async () => {
  const source = {
    WORKSPHERE_EXPECTED_DATABASE: "worksphere_migration_test_20261201",
    WORKSPHERE_EXPECTED_MIGRATION_ROLE: "worksphere_migrator",
    WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS: EXPECTED_SERVER_ADDRESS,
    WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT: String(EXPECTED_SERVER_PORT),
    WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID: EXPECTED_LOCAL_INSTANCE_ID
  };
  const target = await resolveMigrationIntegrationTarget(
    "postgres://user:pass@127.0.0.1:5432/worksphere_migration_test_20261201", { source }
  );
  assert.equal(target.connectionConfig.database, source.WORKSPHERE_EXPECTED_DATABASE);
  assert.equal(target.expectedIdentity.databaseName, source.WORKSPHERE_EXPECTED_DATABASE);
  assert.equal(target.expectedIdentity.roleName, "worksphere_migrator");
  assert.equal(target.expectedIdentity.serverAddress, EXPECTED_SERVER_ADDRESS);
});

test("migration cleanup leaves all unowned artifacts untouched", async () => {
  const calls = [];
  const ownership = createMigrationArtifactOwnership();
  const failures = await cleanupMigrationArtifacts({
    query: async (sql) => { calls.push(sql); throw new Error("must not query when nothing is owned"); }
  }, ownership, { version: "9001", name: "9001_phase1_probe.sql", checksum: "a".repeat(64) });
  assert.deepEqual(failures, []);
  assert.deepEqual(calls, []);
});

test("migration cleanup deletes and drops only artifacts confirmed created by this test", async () => {
  const ownership = createMigrationArtifactOwnership();
  ownership.observe({ type: "history-created", schemaCreated: true, tableCreated: true, schemaOid: "201", tableOid: "202" });
  ownership.observe({ type: "migration-applied", version: "9001", name: "9001_phase1_probe.sql", checksum: "b".repeat(64) });
  ownership.observe({ type: "probe-object-identified", objectOid: "203" });
  const calls = [];
  const client = { async query(sql, params = []) {
    calls.push({ sql, params });
    const normalized = sql.trimStart();
    if (normalized.startsWith("DELETE FROM worksphere_meta.schema_migrations")) return { rowCount: 1 };
    if (normalized.includes("phase1_migration_probe") && normalized.startsWith("SELECT")) return { rows: [{ exists: true, owned: params[0] === "203" }] };
    if (normalized.includes("schema_migrations") && normalized.includes("pg_class")) return { rows: [{ owned: params[0] === "202" }] };
    if (normalized.includes("schema_migrations") && normalized.startsWith("SELECT count")) return { rows: [{ row_count: 0 }] };
    if (normalized.startsWith("SELECT") && normalized.includes("pg_namespace")) return { rows: [{ exists: true, owned: params[0] === "201", empty: true, object_count: 0 }] };
    return { rowCount: 0, rows: [] };
  } };
  const failures = await cleanupMigrationArtifacts(client, ownership, {
    version: "9001", name: "9001_phase1_probe.sql", checksum: "b".repeat(64)
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(calls[0].params, ["9001", "9001_phase1_probe.sql", "b".repeat(64)]);
  assert.ok(calls.some(({ sql }) => sql === "DROP TABLE public.phase1_migration_probe"));
  assert.ok(calls.some(({ sql }) => sql === "DROP TABLE worksphere_meta.schema_migrations"));
  assert.ok(calls.some(({ sql }) => sql === "DROP SCHEMA worksphere_meta"));
  assert.ok(calls.every(({ sql }) => !/CASCADE/i.test(sql)));
});

test("migration cleanup attempts independent owned-artifact cleanup after a failure", async () => {
  const ownership = createMigrationArtifactOwnership();
  ownership.observe({ type: "history-created", schemaCreated: true, tableCreated: true, schemaOid: "301", tableOid: "302" });
  ownership.observe({ type: "migration-applied", version: "9001", name: "9001_phase1_probe.sql", checksum: "c".repeat(64) });
  ownership.observe({ type: "probe-object-identified", objectOid: "303" });
  const calls = [];
  const client = { async query(sql, params = []) {
    calls.push(sql);
    const normalized = sql.trimStart();
    if (normalized.startsWith("DELETE FROM worksphere_meta.schema_migrations")) throw new Error("simulated deletion failure");
    if (normalized.includes("phase1_migration_probe") && normalized.startsWith("SELECT")) return { rows: [{ exists: true, owned: params[0] === "303" }] };
    if (normalized.includes("schema_migrations") && normalized.includes("pg_class")) return { rows: [{ owned: params[0] === "302" }] };
    if (normalized.includes("schema_migrations") && normalized.startsWith("SELECT count")) return { rows: [{ row_count: 1 }] };
    if (normalized.startsWith("SELECT") && normalized.includes("pg_namespace")) return { rows: [{ exists: true, owned: params[0] === "301", empty: false, object_count: 1 }] };
    return { rowCount: 0, rows: [] };
  } };
  const failures = await cleanupMigrationArtifacts(client, ownership, {
    version: "9001", name: "9001_phase1_probe.sql", checksum: "c".repeat(64)
  });
  assert.equal(failures.length, 3);
  assert.match(failures[0].message, /migration history record/);
  assert.ok(calls.some((sql) => sql === "DROP TABLE public.phase1_migration_probe"));
  assert.equal(calls.some((sql) => sql === "DROP TABLE worksphere_meta.schema_migrations"), false);
  assert.equal(calls.some((sql) => sql === "DROP SCHEMA worksphere_meta"), false);
});

test("migration cleanup refuses artifacts after ambiguous ownership outcomes", async () => {
  const ownership = createMigrationArtifactOwnership();
  ownership.observe({ type: "migration-uncertain", version: "9001" });
  const calls = [];
  const failures = await cleanupMigrationArtifacts({
    query: async (sql) => { calls.push(sql); return { rowCount: 0, rows: [] }; }
  }, ownership, { version: "9001", name: "9001_phase1_probe.sql", checksum: "d".repeat(64) });
  assert.ok(failures.some((error) => /migration outcome is ambiguous/.test(error.message)));
  assert.equal(calls.length, 0);
});
