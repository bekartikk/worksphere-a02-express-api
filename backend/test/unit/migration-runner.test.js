import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import * as migrationRunnerModule from "../../src/db/migration-runner.js";
import {
  checksumMigration, classifyRateLimitMigrationInventory, classifyRateLimitMigrationRecovery, loadMigrations,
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
const RATE_LIMIT_OWNER_ROLE = "worksphere_rate_limit_owner";
const EXPECTED_SERVER_ADDRESS = "127.0.0.1";
const EXPECTED_SERVER_PORT = 5432;
const EXPECTED_LOCAL_INSTANCE_ID = "22222222-2222-4222-8222-222222222222";

function rateLimitInventory({ populated = false, overrides = {} } = {}) {
  const empty = { relations: [], functions: [], types: [], columns: [], constraints: [], policies: [], triggers: [], rules: [], defaults: [] };
  const schema = {
    ownerMatches: true, ownerUsage: true, ownerCreate: true,
    migratorUsage: true, migratorCreate: true,
    appUsage: true, appCreate: false, authnUsage: true, authnCreate: false,
    workerUsage: true, workerCreate: false,
    publicAccess: false, unexpectedAcl: false, grantableAcl: false
  };
  if (!populated) return {
    inspectionComplete: true, unknownDependencyCount: 0, schema, ...empty,
    defaultAclCount: 0,
    functionGrants: { consumeApp: false, consumeAuthn: false, consumeWorker: false, pruneWorker: false,
      pruneApp: false, pruneAuthn: false, unexpected: false },
    typeGrants: { unexpected: false },
    tableGrants: { unexpected: false },
    ...overrides
  };
  schema.migratorCreate = false;
  return {
    inspectionComplete: true, unknownDependencyCount: 0, schema,
    relations: [
      { name: "rate_limit_buckets", kind: "r", owner: RATE_LIMIT_OWNER_ROLE, rowSecurity: true, forceRowSecurity: true },
      { name: "rate_limit_buckets_expiry_idx", kind: "i", owner: RATE_LIMIT_OWNER_ROLE, primaryIndex: false, indexValid: true, indexReady: true },
      { name: "rate_limit_buckets_pkey", kind: "i", owner: RATE_LIMIT_OWNER_ROLE, primaryIndex: true, indexValid: true, indexReady: true }
    ],
    functions: [
      { identity: "consume_rate_limit(bytea, integer, integer)", owner: RATE_LIMIT_OWNER_ROLE, securityDefiner: true,
        language: "plpgsql", volatility: "v", returnType: "record",
        config: ["search_path=pg_catalog, worksphere_rate_limit, pg_temp", "row_security=on"] },
      { identity: "prune_expired_rate_limits(integer)", owner: RATE_LIMIT_OWNER_ROLE, securityDefiner: true,
        language: "plpgsql", volatility: "v", returnType: "integer",
        config: ["search_path=pg_catalog, worksphere_rate_limit, pg_temp", "row_security=on"] }
    ],
    types: [
      { name: "_rate_limit_buckets", owner: RATE_LIMIT_OWNER_ROLE, kind: "b" },
      { name: "rate_limit_buckets", owner: RATE_LIMIT_OWNER_ROLE, kind: "c" }
    ],
    columns: [
      { identity: "expires_at:timestamp with time zone", notNull: true, hasAcl: false },
      { identity: "key_digest:bytea", notNull: true, hasAcl: false },
      { identity: "request_count:integer", notNull: true, hasAcl: false },
      { identity: "window_seconds:integer", notNull: true, hasAcl: false },
      { identity: "window_started_at:timestamp with time zone", notNull: true, hasAcl: false }
    ],
    constraints: [
      { name: "rate_limit_buckets_expiry_ck", validated: true, kind: "c" },
      { name: "rate_limit_buckets_key_digest_check", validated: true, kind: "c" },
      { name: "rate_limit_buckets_pkey", validated: true, kind: "p" },
      { name: "rate_limit_buckets_request_count_check", validated: true, kind: "c" },
      { name: "rate_limit_buckets_window_seconds_check", validated: true, kind: "c" }
    ],
    policies: [{ name: "rate_limit_owner_access", command: "*", roles: [RATE_LIMIT_OWNER_ROLE], using: "true", check: "true" }],
    triggers: [], rules: [], defaults: [], defaultAclCount: 0,
    functionGrants: { consumeApp: true, consumeAuthn: true, consumeWorker: false,
      pruneWorker: true, pruneApp: false, pruneAuthn: false, unexpected: false },
    typeGrants: { unexpected: false },
    tableGrants: { unexpected: false },
    ...overrides
  };
}

function recoveryInventoryRow(populated) {
  const inventory = rateLimitInventory({ populated });
  const schema = inventory.schema;
  return {
    schema_exists: true, owner_matches: schema.ownerMatches, owner_usage: schema.ownerUsage,
    owner_create: schema.ownerCreate, migrator_usage: schema.migratorUsage,
    migrator_create: schema.migratorCreate, app_usage: schema.appUsage, app_create: schema.appCreate,
    authn_usage: schema.authnUsage, authn_create: schema.authnCreate, worker_usage: schema.workerUsage,
    worker_create: schema.workerCreate, public_access: schema.publicAccess,
    unexpected_acl: schema.unexpectedAcl, grantable_acl: schema.grantableAcl,
    relations: inventory.relations, functions: inventory.functions, types: inventory.types, columns: inventory.columns,
    constraints: inventory.constraints, policies: inventory.policies, triggers: inventory.triggers,
    rules: inventory.rules, defaults: inventory.defaults, default_acl_count: inventory.defaultAclCount,
    unknown_dependency_count: inventory.unknownDependencyCount,
    consume_app: inventory.functionGrants.consumeApp, consume_authn: inventory.functionGrants.consumeAuthn,
    consume_worker: inventory.functionGrants.consumeWorker, prune_worker: inventory.functionGrants.pruneWorker,
    prune_app: inventory.functionGrants.pruneApp, prune_authn: inventory.functionGrants.pruneAuthn,
    unexpected_function_acl: inventory.functionGrants.unexpected,
    unexpected_type_acl: inventory.typeGrants.unexpected,
    unexpected_table_acl: inventory.tableGrants.unexpected
  };
}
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
  constructor({ history = [], historyTable = false, historySchema = historyTable, legacySchema = false, artifacts = false, userSessionsArtifact = false, failAt = null, failRollback = false, failInventory = false, databaseName = EXPECTED_DATABASE, roleName = EXPECTED_ROLE, roleAttributes = {}, ownerRoleAttributes = {}, ownerMembershipOptions = {}, extraRoleMemberships = [], receivedRoleMembership = false, grantedRoleMembership = false, wrongMigrationIdentity = false, rateLimitSchemaOverrides = {}, recoveryInventoryOverrides = {}, serverAddress = EXPECTED_SERVER_ADDRESS, serverPort = EXPECTED_SERVER_PORT, instanceMarker = `worksphere-local-instance:v1:${EXPECTED_LOCAL_INSTANCE_ID}` } = {}) {
    this.history = structuredClone(history);
    this.historyTable = historyTable;
    this.historySchema = historySchema;
    this.historySchemaOid = "1001";
    this.historyTableOid = "1002";
    this.legacySchema = legacySchema;
    this.artifacts = artifacts;
    this.userSessionsArtifact = userSessionsArtifact;
    this.failAt = failAt;
    this.failRollback = failRollback;
    this.failInventory = failInventory;
    this.databaseName = databaseName;
    this.roleName = roleName;
    this.roleAttributes = { rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false, rolreplication: false, ...roleAttributes };
    this.ownerRoleAttributes = { rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false, rolreplication: false, ...ownerRoleAttributes };
    this.ownerMembershipOptions = { admin_option: false, inherit_option: false, set_option: true, ...ownerMembershipOptions };
    this.extraRoleMemberships = structuredClone(extraRoleMemberships);
    this.receivedRoleMembership = receivedRoleMembership;
    this.grantedRoleMembership = grantedRoleMembership;
    this.wrongMigrationIdentity = wrongMigrationIdentity;
    this.rateLimitSchemaOverrides = rateLimitSchemaOverrides;
    this.recoveryInventoryOverrides = recoveryInventoryOverrides;
    this.serverAddress = serverAddress;
    this.serverPort = serverPort;
    this.instanceMarker = instanceMarker;
    this.commitCount = 0;
    this.calls = [];
    this.migrationBodies = 0;
    this.rateLimitProbe = false;
    this.migratorCanCreateRateLimitSchema = true;
    this.userSessionsMigrations = [];
    this.userSessionsTable = false;
    this.currentMigrationVersion = null;
    this.effectiveRole = EXPECTED_ROLE;
    this.releases = [];
    this.ended = 0;
  }
  async connect() {
    const pool = this;
    let snapshot;
    return {
      async query(query, params = []) {
        const sql = String(query).trim();
        pool.calls.push({ sql, params, role: pool.effectiveRole });
        if (sql === "ROLLBACK" && pool.failRollback) throw new Error("simulated rollback failure");
        if (pool.failAt === sql || pool.failAt === "INSERT" && sql.startsWith("INSERT INTO worksphere_meta.schema_migrations")) throw new Error(`simulated ${pool.failAt} failure`);
        if (pool.failAt === "ROLE_MEMBERSHIP_QUERY" && sql.includes("FROM pg_catalog.pg_auth_members AS membership")) throw new Error("simulated role membership query failure");
        if (sql.includes("inet_server_addr()")) {
          return { rows: [{ database_name: pool.databaseName, role_name: pool.roleName, server_address: pool.serverAddress, server_port: pool.serverPort, instance_marker: pool.instanceMarker }] };
        }
        if (sql.includes("WITH target_schema AS") && sql.includes("pg_catalog.pg_default_acl")) {
          if (pool.failInventory) throw new Error("simulated catalog inventory failure");
          return { rows: [{ ...recoveryInventoryRow(pool.rateLimitProbe), ...pool.recoveryInventoryOverrides }] };
        }
        if (sql.includes("FROM pg_catalog.pg_roles AS role") && params[0] === RATE_LIMIT_OWNER_ROLE) {
          return { rows: [{ role_name: RATE_LIMIT_OWNER_ROLE, ...pool.ownerRoleAttributes }] };
        }
        if (sql.includes("FROM pg_catalog.pg_roles AS role")) {
          return { rows: [{ role_name: pool.roleName, ...pool.roleAttributes }] };
        }
        if (sql.includes("FROM pg_catalog.pg_auth_members AS membership") && sql.includes("member_role.rolname IN")) {
          const memberships = [{
            member_role: EXPECTED_ROLE,
            granted_role: RATE_LIMIT_OWNER_ROLE,
            ...pool.ownerMembershipOptions
          }, ...pool.extraRoleMemberships];
          if (pool.receivedRoleMembership) memberships.push({ member_role: EXPECTED_ROLE, granted_role: "unexpected_received_role", admin_option: false, inherit_option: false, set_option: true });
          if (pool.grantedRoleMembership) memberships.push({ member_role: "unexpected_member_role", granted_role: EXPECTED_ROLE, admin_option: false, inherit_option: false, set_option: true });
          return { rows: memberships };
        }
        if (sql.includes("FROM pg_catalog.pg_auth_members AS membership")) {
          const memberships = [...(pool.extraRoleMemberships ?? [])];
          if (pool.receivedRoleMembership) memberships.push({ member_role: EXPECTED_ROLE, granted_role: "unexpected_role" });
          if (pool.grantedRoleMembership) memberships.push({ member_role: "unexpected_member", granted_role: EXPECTED_ROLE });
          return { rows: memberships };
        }
        if (sql.includes("pg_catalog.has_schema_privilege('worksphere_migrator', namespace.oid, 'USAGE')")) {
          return { rows: [{ schema_owner_matches: true, schema_valid: true,
            migrator_usage: true, migrator_create: pool.migratorCanCreateRateLimitSchema,
            owner_create: true, app_usage: true, app_create: false,
            authn_usage: true, authn_create: false, worker_usage: true, worker_create: false,
            public_access: false, unexpected_schema_acl: false, ...pool.rateLimitSchemaOverrides }] };
        }
        if (sql.includes("pg_catalog.to_regclass($1) IS NOT NULL AS found")) {
          return { rows: [{ found: pool.historyTable }] };
        }
        if (sql.includes("SELECT version, name, checksum") && sql.includes("WHERE version = $1")) {
          return { rows: structuredClone(pool.history.filter((row) => row.version.trim() === params[0])) };
        }
        if (sql.startsWith("SELECT version FROM worksphere_meta.schema_migrations")) {
          return { rows: pool.history.map(({ version }) => ({ version })) };
        }
        if (sql.includes("namespace.nspowner = owner.oid AS schema_valid")) {
          return { rows: [{ schema_valid: true, migrator_create: pool.migratorCanCreateRateLimitSchema }] };
        }
        if (sql.includes("has_schema_privilege('worksphere_migrator', 'worksphere_rate_limit', 'CREATE') AS migrator_create")) {
          return { rows: [{ migrator_create: pool.migratorCanCreateRateLimitSchema }] };
        }
        if (sql.includes("pg_catalog.pg_class AS relation") && sql.includes("namespace.nspname = 'worksphere_rate_limit'")) {
          return { rows: [{ found: pool.rateLimitProbe }] };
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
        if (sql === "BEGIN") { snapshot = { history: structuredClone(pool.history), historyTable: pool.historyTable, historySchema: pool.historySchema, bodies: pool.migrationBodies, userSessionsTable: pool.userSessionsTable, rateLimitProbe: pool.rateLimitProbe, migratorCanCreateRateLimitSchema: pool.migratorCanCreateRateLimitSchema, currentMigrationVersion: pool.currentMigrationVersion, effectiveRole: pool.effectiveRole }; return { rows: [] }; }
        if (sql === "ROLLBACK") { if (snapshot) Object.assign(pool, { history: snapshot.history, historyTable: snapshot.historyTable, historySchema: snapshot.historySchema, migrationBodies: snapshot.bodies, userSessionsTable: snapshot.userSessionsTable, rateLimitProbe: snapshot.rateLimitProbe, migratorCanCreateRateLimitSchema: snapshot.migratorCanCreateRateLimitSchema, currentMigrationVersion: snapshot.currentMigrationVersion, effectiveRole: snapshot.effectiveRole }); return { rows: [] }; }
        if (sql === "COMMIT") {
          pool.commitCount++;
          if ((pool.failAt === "COMMIT_AMBIGUOUS" && pool.commitCount === 2) ||
            (pool.failAt === "COMMIT_AMBIGUOUS_0003" && pool.currentMigrationVersion === "0003") ||
            (pool.failAt === "COMMIT_AMBIGUOUS_0016" && pool.currentMigrationVersion === "0016")) {
            // Simulate PostgreSQL committing successfully while the client loses the response.
            snapshot = undefined;
            pool.failAt = null;
            throw new Error("simulated lost COMMIT response after commit");
          }
          pool.currentMigrationVersion = null;
          return { rows: [] };
        }
        if (sql === "SELECT current_user AS role_name, session_user AS session_role") {
          return { rows: [{ role_name: pool.wrongMigrationIdentity && pool.currentMigrationVersion === "0016" ? "unexpected_role" : pool.effectiveRole, session_role: EXPECTED_ROLE }] };
        }
        if (pool.failAt === "MIGRATION_SQL" && (sql.includes("CREATE TABLE public.rate_limit_probe") || sql.includes("CREATE TABLE worksphere_rate_limit.rate_limit_buckets") || sql.includes("CREATE TYPE membership_role"))) {
          throw new Error("simulated migration SQL failure");
        }
        if (sql.startsWith("CREATE TABLE public.rate_limit_probe")) { pool.rateLimitProbe = true; return { rows: [] }; }
        if (sql.includes("CREATE TABLE worksphere_rate_limit.rate_limit_buckets")) {
          pool.rateLimitProbe = true;
          pool.migratorCanCreateRateLimitSchema = false;
          pool.currentMigrationVersion = "0016";
          pool.migrationBodies++;
          return { rows: [] };
        }
        if (sql === "REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator") {
          pool.migratorCanCreateRateLimitSchema = false;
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

async function makeRateLimitMigrationFixture(t, { includeFollowup = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worksphere-rate-limit-migration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const history = [];
  for (let number = 1; number <= 15; number++) {
    const version = String(number).padStart(4, "0");
    const name = `${version}_prior.sql`;
    const sql = `SELECT '${version} prior migration';\n`;
    await writeFile(path.join(directory, name), sql);
    history.push({ version, name, checksum: checksumMigration(sql) });
  }
  const migrationSql = "CREATE TABLE worksphere_rate_limit.rate_limit_buckets (id integer);\n";
  await writeFile(path.join(directory, "0016_rate_limit_storage.sql"), migrationSql);
  if (includeFollowup) await writeFile(path.join(directory, "0017_followup.sql"), "SELECT 'follow-up migration';\n");
  return { directory, history };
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

test("migration role and session authorization changes are rejected", () => {
  const unsafeStatements = [
    "SET ROLE worksphere_app;",
    "SET /* inline comment */ ROLE worksphere_app;",
    "SET -- line comment\nROLE worksphere_app;",
    "SET LOCAL ROLE worksphere_app;",
    "SET LOCAL /* inline comment */ ROLE worksphere_app;",
    "SET SESSION ROLE worksphere_app;",
    "RESET ROLE;",
    "RESET /* inline comment */ ROLE;",
    "SET SESSION AUTHORIZATION worksphere_app;",
    "SET SESSION /* inline comment */ AUTHORIZATION worksphere_app;",
    "RESET SESSION AUTHORIZATION;",
    "RESET ALL;",
    "SET ROLE \"worksphere_app\";",
    "SET \"role\" = 'worksphere_app';",
    "RESET \"role\";",
    "DO $body$ BEGIN SET ROLE worksphere_app; END $body$;",
    "DO $body$ BEGIN SET /* body comment */ ROLE worksphere_app; END $body$;",
    "DO $body$ BEGIN SET -- body line comment\nROLE worksphere_app; END $body$;",
    "CREATE FUNCTION test_role() RETURNS void LANGUAGE plpgsql AS 'BEGIN SET /* body comment */ ROLE worksphere_app; END';",
    "CREATE FUNCTION test_role() RETURNS void LANGUAGE plpgsql AS E'BEGIN\\n SET\\x20ROLE worksphere_app; END';",
    "SELECT pg_catalog.set_config('role', 'worksphere_app', true);",
    "SELECT set_config(E'role', 'worksphere_app', true);",
    "SELECT set_config($setting$session_authorization$setting$, 'worksphere_app', true);",
    "SELECT set_config(setting_name, 'worksphere_app', true);"
  ];
  for (const statement of unsafeStatements) {
    assert.throws(
      () => unwrapMigrationTransaction(`CREATE TABLE sample(id int); ${statement}`),
      /role or session authorization changes/
    );
  }
  const dynamicRoleStatements = [
    "DO $body$ BEGIN EXECUTE 'SET ROLE worksphere_app'; END $body$;",
    "DO $body$ BEGIN EXECUTE 'RESET ' || 'ROLE'; END $body$;",
    "CREATE FUNCTION dynamic_role() RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'SET ROLE worksphere_app'; END $$;"
  ];
  for (const statement of dynamicRoleStatements) {
    assert.throws(
      () => unwrapMigrationTransaction(`CREATE TABLE sample(id int); ${statement}`),
      /dynamic SQL whose role behavior cannot be classified safely/
    );
  }
  assert.doesNotThrow(() => unwrapMigrationTransaction("UPDATE sample SET role = requested_role;"));
  assert.doesNotThrow(() => unwrapMigrationTransaction("UPDATE sample SET \"role\" = requested_role;"));
});

test("migration role detector rejects unsupported procedural languages and opaque body forms", () => {
  const unsafeBodies = [
    `CREATE FUNCTION hidden_role_change() RETURNS void LANGUAGE plpython3u AS $$\n      plpy.execute("SET ROLE worksphere_rate_limit_owner")\n    $$;`,
    `DO LANGUAGE plpython3u $$\n      plpy.execute("SELECT pg_catalog.set_config('role', 'worksphere_rate_limit_owner', true)")\n    $$;`,
    "CREATE FUNCTION sql_standard_body() RETURNS void LANGUAGE sql BEGIN ATOMIC SET ROLE worksphere_rate_limit_owner; END;"
  ];
  for (const sql of unsafeBodies) {
    assert.throws(() => unwrapMigrationTransaction(sql), /language whose role behavior|body form whose execution path/);
  }
});

test("migration role detector rejects dynamic PL/pgSQL SQL in every execution context", () => {
  const unsafeBodies = [
    `CREATE FUNCTION dynamic_for_role() RETURNS void LANGUAGE plpgsql AS $$\n      DECLARE item record; BEGIN\n        FOR item IN EXECUTE 'SET ROLE worksphere_rate_limit_owner' LOOP NULL; END LOOP;\n      END;\n    $$;`,
    `CREATE FUNCTION dynamic_query_role() RETURNS SETOF integer LANGUAGE plpgsql AS $$\n      BEGIN RETURN QUERY EXECUTE 'SELECT pg_catalog.set_config(''role'', ''worksphere_rate_limit_owner'', true)'; END;\n    $$;`
  ];
  for (const sql of unsafeBodies) {
    assert.throws(() => unwrapMigrationTransaction(sql), /dynamic SQL whose role behavior cannot be classified/);
  }
});

test("role detection ignores comments and unrelated string/identifier occurrences", () => {
  const safeSql = `
    -- SET ROLE worksphere_app;
    /* RESET ROLE; /* nested SET LOCAL ROLE x; */ SET SESSION AUTHORIZATION x; */
    SELECT 'SET ROLE worksphere_app; RESET ROLE;';
    SELECT E'SET\\x20ROLE worksphere_app';
    SELECT $$SET ROLE worksphere_app; RESET ROLE;$$;
    SELECT "SET", "ROLE" FROM sample;
    UPDATE sample SET "role" = requested_role;
    SELECT set_config('app.current_organization_id', '00000000-0000-0000-0000-000000000000', true);
    CREATE FUNCTION harmless_text() RETURNS text LANGUAGE plpgsql AS 'BEGIN RAISE NOTICE ''SET ROLE worksphere_app''; RETURN ''RESET ROLE''; END';
    CREATE TRIGGER harmless_trigger AFTER INSERT ON sample EXECUTE FUNCTION harmless_text();
  `;
  assert.equal(unwrapMigrationTransaction(safeSql), safeSql);
});

test("unclassifiable Unicode-escaped executable bodies fail closed", () => {
  assert.throws(
    () => unwrapMigrationTransaction("CREATE FUNCTION opaque() RETURNS void LANGUAGE plpgsql AS U&'BEGIN\\0053ET ROLE x; END';"),
    /Unicode-escaped function body/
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
  const expectedMigrations = await loadMigrations(migrationsDirectory);
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  const result = await runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } });
  assert.equal(result.applied.length, expectedMigrations.length);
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
    /Could not verify the provisioned PostgreSQL destination and migration role/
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
    /Could not verify the provisioned PostgreSQL destination and migration role/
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
    /Could not verify the provisioned PostgreSQL destination and migration role/
  );
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.migrationBodies, 0);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("SELECT pg_advisory_lock") || sql.startsWith("CREATE SCHEMA")), false);
  assert.match(fake.releases[0].message, /discard/);
});

test("Neon pooler remote URL is rejected before pool connection or advisory lock", async (t) => {
  const remoteVariables = {
    WORKSPHERE_EXPECTED_REMOTE_DATABASE: "worksphere_remote_test",
    WORKSPHERE_EXPECTED_REMOTE_MIGRATION_ROLE: EXPECTED_ROLE,
    WORKSPHERE_EXPECTED_REMOTE_HOSTNAME: "ep-spring-sky-123456.us-east-2.aws.neon.tech",
    WORKSPHERE_EXPECTED_REMOTE_SERVER_PORT: "5432",
    WORKSPHERE_EXPECTED_REMOTE_INSTANCE_ID: "33333333-3333-4333-8333-333333333333"
  };
  const previousValues = Object.fromEntries(Object.keys(remoteVariables).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previousValues)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, remoteVariables);

  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({
    connectionString: "postgresql://worksphere_migrator@ep-spring-sky-123456-pooler.us-east-2.aws.neon.tech/worksphere_remote_test",
    migrationsDirectory,
    logger: { info() {} },
    remote: true
  }), /direct Neon endpoint/);
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.releases.length, 0);
});

test("wrong remote endpoint hostname is rejected before pool connection or advisory lock", async (t) => {
  const remoteVariables = {
    WORKSPHERE_EXPECTED_REMOTE_DATABASE: "worksphere_remote_test",
    WORKSPHERE_EXPECTED_REMOTE_MIGRATION_ROLE: EXPECTED_ROLE,
    WORKSPHERE_EXPECTED_REMOTE_HOSTNAME: "ep-expected.us-east-2.aws.neon.tech",
    WORKSPHERE_EXPECTED_REMOTE_SERVER_PORT: "5432",
    WORKSPHERE_EXPECTED_REMOTE_INSTANCE_ID: "33333333-3333-4333-8333-333333333333"
  };
  const previousValues = Object.fromEntries(Object.keys(remoteVariables).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previousValues)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, remoteVariables);

  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({
    connectionString: "postgresql://worksphere_migrator@ep-other.us-east-2.aws.neon.tech/worksphere_remote_test",
    migrationsDirectory,
    logger: { info() {} },
    remote: true
  }), /does not match the expected remote PostgreSQL hostname/u);
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.releases.length, 0);
});

test("missing remote endpoint hostname is rejected before pool connection", async (t) => {
  const remoteVariables = {
    WORKSPHERE_EXPECTED_REMOTE_DATABASE: "worksphere_remote_test",
    WORKSPHERE_EXPECTED_REMOTE_MIGRATION_ROLE: EXPECTED_ROLE,
    WORKSPHERE_EXPECTED_REMOTE_SERVER_PORT: "5432",
    WORKSPHERE_EXPECTED_REMOTE_INSTANCE_ID: "33333333-3333-4333-8333-333333333333"
  };
  const previousValues = Object.fromEntries([
    ...Object.keys(remoteVariables), "WORKSPHERE_EXPECTED_REMOTE_HOSTNAME"
  ].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previousValues)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, remoteVariables);
  delete process.env.WORKSPHERE_EXPECTED_REMOTE_HOSTNAME;

  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({
    connectionString: "postgresql://worksphere_migrator@ep-spring-sky-123456.us-east-2.aws.neon.tech/worksphere_remote_test",
    migrationsDirectory,
    logger: { info() {} },
    remote: true
  }), /WORKSPHERE_EXPECTED_REMOTE_HOSTNAME/u);
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.releases.length, 0);
});

test("a missing or mismatched provisioned instance marker fails before migration work", async (t) => {
  const fake = new FakePool({ instanceMarker: "worksphere-local-instance:v1:33333333-3333-4333-8333-333333333333" });
  const runner = useFakePool(t, fake);
  await assert.rejects(
    runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory, logger: { info() {} } }),
    /Could not verify the provisioned PostgreSQL destination and migration role/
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

test("migrations through 0015 do not run rate-limit owner preflight", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worksphere-migration-runner-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "0015_prior.sql"), "SELECT 'prior migration';\n");
  const fake = new FakePool({ historyTable: true });
  const runner = useFakePool(t, fake);
  await runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } });
  assert.equal(fake.calls.some(({ sql }) => sql.includes("worksphere_rate_limit_owner")), false);
  assert.equal(fake.calls.some(({ sql }) => sql.includes("member_role.rolname IN ($1, $2)")), false);
  assert.deepEqual(fake.history.map(({ version }) => version), ["0015"]);
});

test("pending migration 0016 verifies owner role, exact SET-only membership, and schema before DDL", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const fake = new FakePool({ historyTable: true, history });
  const runner = useFakePool(t, fake);
  await runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } });

  const ownerRoleCheck = fake.calls.findIndex(({ sql, params }) => sql.includes("FROM pg_catalog.pg_roles AS role") && params[0] === RATE_LIMIT_OWNER_ROLE);
  const membershipCheck = fake.calls.findIndex(({ sql }) => sql.includes("member_role.rolname IN ($1, $2)"));
  const schemaCheck = fake.calls.findIndex(({ sql }) => sql.includes("pg_catalog.has_schema_privilege('worksphere_migrator', namespace.oid, 'USAGE')"));
  const migrationSql = fake.calls.findIndex(({ sql }) => sql.includes("CREATE TABLE worksphere_rate_limit.rate_limit_buckets"));
  assert.ok(ownerRoleCheck >= 0 && membershipCheck > ownerRoleCheck && schemaCheck > membershipCheck && migrationSql > schemaCheck);
  assert.deepEqual(fake.calls[membershipCheck].params, [EXPECTED_ROLE, RATE_LIMIT_OWNER_ROLE]);
  assert.match(fake.calls[membershipCheck].sql, /membership\.admin_option/);
  assert.match(fake.calls[membershipCheck].sql, /membership\.inherit_option/);
  assert.match(fake.calls[membershipCheck].sql, /membership\.set_option/);
  assert.equal(fake.calls[migrationSql].role, EXPECTED_ROLE);
  assert.equal(fake.calls.some(({ sql }) => /^\s*(SET|RESET)\s+(LOCAL\s+)?ROLE\b/i.test(sql)), false);

  const identityCheck = fake.calls.findIndex(({ sql }, index) => index > migrationSql && sql === "SELECT current_user AS role_name, session_user AS session_role");
  const historyInsert = fake.calls.findIndex(({ sql, params }) => sql.startsWith("INSERT INTO worksphere_meta.schema_migrations") && params[0] === "0016");
  const transactionBegin = fake.calls.findIndex(({ sql }) => sql === "BEGIN");
  const transactionCommit = fake.calls.findIndex(({ sql }, index) => index > historyInsert && sql === "COMMIT");
  assert.ok(transactionBegin >= 0 && transactionBegin < migrationSql);
  assert.ok(identityCheck > migrationSql && identityCheck < historyInsert && historyInsert < transactionCommit);
  assert.equal(fake.calls[identityCheck].role, EXPECTED_ROLE);
  assert.equal(fake.calls[historyInsert].role, EXPECTED_ROLE);
  assert.equal(fake.migratorCanCreateRateLimitSchema, false);
  assert.equal(fake.history.filter(({ version }) => version === "0016").length, 1);
});

test("pending migration 0016 rejects unsafe owner attributes, membership options, and schema ACLs", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const invalidStates = [
    { ownerRoleAttributes: { rolcanlogin: true } },
    { ownerRoleAttributes: { rolsuper: true } },
    { ownerRoleAttributes: { rolbypassrls: true } },
    { ownerRoleAttributes: { rolcreatedb: true } },
    { ownerRoleAttributes: { rolcreaterole: true } },
    { ownerRoleAttributes: { rolinherit: true } },
    { ownerRoleAttributes: { rolreplication: true } },
    { ownerMembershipOptions: { admin_option: true } },
    { ownerMembershipOptions: { inherit_option: true } },
    { ownerMembershipOptions: { set_option: false } },
    { receivedRoleMembership: true },
    { grantedRoleMembership: true },
    { extraRoleMemberships: [{ member_role: "unexpected", granted_role: RATE_LIMIT_OWNER_ROLE, admin_option: false, inherit_option: false, set_option: true }] },
    { rateLimitSchemaOverrides: { schema_owner_matches: false } },
    { rateLimitSchemaOverrides: { migrator_create: false } },
    { rateLimitSchemaOverrides: { app_create: true } },
    { rateLimitSchemaOverrides: { unexpected_schema_acl: true } }
  ];

  for (const state of invalidStates) {
    const fake = new FakePool({ historyTable: true, history, ...state });
    const runner = useFakePool(t, fake);
    await assert.rejects(runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } }));
    assert.equal(fake.calls.some(({ sql }) => sql.includes("CREATE TABLE worksphere_rate_limit.rate_limit_buckets")), false);
    assert.equal(fake.history.some(({ version }) => version === "0016"), false);
  }
});

test("migration 0016 requires operator review after rollback because the inventory is diagnostic only", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const fake = new FakePool({ historyTable: true, history, failAt: "MIGRATION_SQL" });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } }), /recovery requires operator review/u);
  assert.ok(fake.calls.some(({ sql }) => sql === "ROLLBACK"));
  assert.ok(fake.calls.some(({ sql }) => sql.includes("pg_catalog.pg_default_acl")));
  assert.equal(fake.history.some(({ version }) => version === "0016"), false);
  assert.equal(fake.rateLimitProbe, false);
  assert.equal(fake.migratorCanCreateRateLimitSchema, true);
  assert.equal(fake.calls.some(({ sql }) => sql === "REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator"), false);
});

test("migration 0016 recovery requires operator review when catalog inventory fails", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const fake = new FakePool({ historyTable: true, history, failAt: "MIGRATION_SQL", failInventory: true });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } }), /could not be reconciled; stop for operator review/);
  assert.ok(fake.calls.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(fake.calls.some(({ sql }) => sql === "REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator"), false);
  assert.ok(fake.releases.some((release) => /discard/.test(release?.message ?? "")));
});

test("migration 0016 does not clean up when rollback cannot be confirmed", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const fake = new FakePool({ historyTable: true, history, failAt: "MIGRATION_SQL", failRollback: true });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } }), /recovery requires operator review/);
  assert.equal(fake.history.some(({ version }) => version === "0016"), false);
  assert.equal(fake.calls.some(({ sql }) => sql === "REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator"), false);
  assert.match(fake.releases[0].message, /discard/);
});

test("migration 0016 role identity mismatch rolls back and remains operator-review without exhaustive inventory", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const fake = new FakePool({ historyTable: true, history, wrongMigrationIdentity: true });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } }), /recovery requires operator review/u);
  assert.ok(fake.calls.some(({ sql }) => sql === "ROLLBACK"));
  assert.equal(fake.history.some(({ version }) => version === "0016"), false);
  const migrationSql = fake.calls.findIndex(({ sql }) => sql.includes("CREATE TABLE worksphere_rate_limit.rate_limit_buckets"));
  const identity = fake.calls.findIndex(({ sql }, index) => index > migrationSql && sql === "SELECT current_user AS role_name, session_user AS session_role");
  const historyInsert = fake.calls.findIndex(({ sql, params }) => sql.startsWith("INSERT INTO worksphere_meta.schema_migrations") && params[0] === "0016");
  assert.ok(identity > migrationSql);
  assert.equal(fake.history.some(({ version }) => version === "0016"), false);
  assert.equal(historyInsert, -1);
  assert.equal(fake.migratorCanCreateRateLimitSchema, true);
  assert.equal(fake.calls.some(({ sql }) => sql === "REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator"), false);
});

test("ambiguous migration 0016 commit always requires operator review", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const fake = new FakePool({ historyTable: true, history, failAt: "COMMIT_AMBIGUOUS_0016" });
  const runner = useFakePool(t, fake);
  const options = { connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } };
  await assert.rejects(runner(options), /recovery requires operator review/u);
  assert.equal(fake.history.filter(({ version }) => version === "0016").length, 1);
  assert.equal(fake.calls.some(({ sql }) => sql === "REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator"), false);
  assert.equal(fake.calls.filter(({ sql }) => sql.includes("CREATE TABLE worksphere_rate_limit.rate_limit_buckets")).length, 1);
});

test("recovery classifier retains operator review for rollback and commit states without complete inventory", () => {
  const base = { identityVerified: true, schemaValid: true, ledgerRows: [], hasArtifacts: false, migratorCanCreate: true, expectedChecksum: "a".repeat(64) };
  assert.equal(classifyRateLimitMigrationRecovery(base), "operator-review");
  assert.equal(classifyRateLimitMigrationRecovery({ ...base, rollbackConfirmed: true }), "operator-review");
  assert.equal(classifyRateLimitMigrationRecovery({ ...base, rollbackConfirmed: true, schemaInventoryState: "empty" }), "operator-review");
  assert.equal(classifyRateLimitMigrationRecovery({
    ...base, rollbackConfirmed: false, ledgerRows: [{ version: "0016", name: "0016_rate_limit_storage.sql", checksum: "a".repeat(64) }],
    hasArtifacts: true, migratorCanCreate: false, schemaInventoryState: "expected"
  }), "operator-review");
  assert.equal(classifyRateLimitMigrationRecovery({
    ...base, ledgerRows: [{ version: "0016", name: "0016_rate_limit_storage.sql", checksum: "wrong" }], hasArtifacts: true
  }), "operator-review");
  assert.equal(classifyRateLimitMigrationRecovery({ ...base, identityVerified: false, rollbackConfirmed: true }), "operator-review");
});

test("migration 0016 inventory remains operator-review for altered, extra, or incompletely inspected objects", () => {
  const expectedLooking = rateLimitInventory({ populated: true });
  const alteredFunction = { ...expectedLooking, functions: expectedLooking.functions.map((item) => ({
    ...item, definition: "CREATE FUNCTION ... altered body", argumentModes: ["OUT"], defaultCount: 1,
    returnProperties: ["unexpected"], securitySettings: ["row_security=off"], grants: ["PUBLIC EXECUTE"]
  })) };
  const alteredIndex = { ...expectedLooking, relations: expectedLooking.relations.map((item) => ({
    ...item, indexDefinition: item.name.endsWith("expiry_idx") ? "CREATE INDEX ... altered expression" : undefined,
    indexedColumns: item.name.endsWith("expiry_idx") ? ["key_digest"] : undefined,
    predicate: item.name.endsWith("expiry_idx") ? "false" : undefined,
    expressions: item.name.endsWith("expiry_idx") ? ["lower(key_digest)"] : undefined
  })) };
  const alteredConstraint = { ...expectedLooking, constraints: expectedLooking.constraints.map((item) => ({
    ...item, definition: item.name.endsWith("expiry_ck") ? "CHECK (false)" : undefined,
    columns: item.name.endsWith("expiry_ck") ? ["key_digest"] : undefined
  })) };
  const alteredPolicy = { ...expectedLooking, policies: expectedLooking.policies.map((item) => ({
    ...item, permissive: false
  })) };
  const alteredDefaults = { ...expectedLooking, columns: expectedLooking.columns.map((item) => ({
    ...item, defaultExpression: "unexpected_default()", generated: "s", identity: "a", collation: "unexpected"
  })) };
  const unexpectedObject = { ...expectedLooking, relations: [...expectedLooking.relations,
    { name: "unexpected_view", kind: "v", owner: RATE_LIMIT_OWNER_ROLE }] };
  const incompleteCatalog = { ...expectedLooking, inspectionComplete: false };
  const incompleteAcl = { ...expectedLooking, functionGrants: undefined, tableGrants: undefined, typeGrants: undefined };

  for (const candidate of [
    rateLimitInventory(), expectedLooking, alteredFunction, alteredIndex, alteredConstraint,
    alteredPolicy, alteredDefaults, unexpectedObject, incompleteCatalog, incompleteAcl,
    { ...expectedLooking, unknownDependencyCount: 1 }
  ]) {
    assert.equal(classifyRateLimitMigrationInventory(candidate), "incomplete");
  }
});

test("migration 0016 SQL keeps object ownership, FORCE RLS, grants and recovery invariants", async () => {
  const migration = (await loadMigrations(migrationsDirectory)).find(({ version }) => version === "0016");
  assert.ok(migration);
  assert.match(migration.sql, /CREATE POLICY rate_limit_owner_access[\s\S]*?TO worksphere_rate_limit_owner[\s\S]*?USING \(true\) WITH CHECK \(true\)/);
  assert.match(migration.sql, /ENABLE ROW LEVEL SECURITY[\s\S]*?FORCE ROW LEVEL SECURITY/);
  assert.match(migration.sql, /SECURITY DEFINER[\s\S]*?SET search_path = pg_catalog, worksphere_rate_limit, pg_temp[\s\S]*?SET row_security = on/);
  assert.match(migration.sql, /ALTER TABLE worksphere_rate_limit\.rate_limit_buckets OWNER TO worksphere_rate_limit_owner/);
  assert.match(migration.sql, /ALTER FUNCTION worksphere_rate_limit\.consume_rate_limit[\s\S]*?OWNER TO worksphere_rate_limit_owner/);
  assert.match(migration.sql, /GRANT EXECUTE ON FUNCTION worksphere_rate_limit\.consume_rate_limit[\s\S]*?TO worksphere_app, worksphere_authn/);
  assert.match(migration.sql, /GRANT EXECUTE ON FUNCTION worksphere_rate_limit\.prune_expired_rate_limits[\s\S]*?TO worksphere_worker/);
  assert.match(migration.sql, /SET LOCAL ROLE worksphere_rate_limit_owner;\s+REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator;\s+RESET ROLE;/);
  assert.match(migration.sql, /current_user <> 'worksphere_migrator' OR session_user <> 'worksphere_migrator'/);
  const withoutApprovedRoleRevoke = migration.sql.replace(
    /SET LOCAL ROLE worksphere_rate_limit_owner;\s+REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator;\s+RESET ROLE;/,
    ""
  );
  assert.doesNotMatch(withoutApprovedRoleRevoke, /\b(?:SET|RESET)\s+(?:LOCAL\s+)?ROLE\b/i);
});

test("migration 0016 grants counter consumption only to API roles and cleanup only to the worker", async () => {
  const migration = (await loadMigrations(migrationsDirectory)).find(({ version }) => version === "0016");
  assert.ok(migration);

  assert.match(migration.sql,
    /GRANT EXECUTE ON FUNCTION worksphere_rate_limit\.consume_rate_limit\(bytea,integer,integer\)\s+TO worksphere_app, worksphere_authn;/i);
  assert.doesNotMatch(migration.sql,
    /GRANT EXECUTE ON FUNCTION worksphere_rate_limit\.consume_rate_limit\(bytea,integer,integer\)[^;]*\bworksphere_worker\b/i);
  assert.match(migration.sql,
    /GRANT EXECUTE ON FUNCTION worksphere_rate_limit\.prune_expired_rate_limits\(integer\)\s+TO worksphere_worker;/i);

  const postconditions = migration.sql.match(
    /DO \$rate_limit_postconditions\$([\s\S]*?)\$rate_limit_postconditions\$;/i
  )?.[1] ?? "";
  const functionGrantGuard = postconditions.match(
    /IF\s+([\s\S]*?)\s+THEN\s+RAISE EXCEPTION 'Migration 0016 function or table grants are not least-privilege'/i
  )?.[1] ?? "";
  assert.ok(functionGrantGuard, "the migration must retain its function-grant postcondition");
  assert.match(functionGrantGuard,
    /NOT\s+pg_catalog\.has_function_privilege\('worksphere_app',\s*'worksphere_rate_limit\.consume_rate_limit\(bytea,integer,integer\)',\s*'EXECUTE'\)/i);
  assert.match(functionGrantGuard,
    /NOT\s+pg_catalog\.has_function_privilege\('worksphere_authn',\s*'worksphere_rate_limit\.consume_rate_limit\(bytea,integer,integer\)',\s*'EXECUTE'\)/i);
  assert.match(functionGrantGuard,
    /OR\s+pg_catalog\.has_function_privilege\('worksphere_worker',\s*'worksphere_rate_limit\.consume_rate_limit\(bytea,integer,integer\)',\s*'EXECUTE'\)/i,
    "the positive privilege predicate in the failing OR guard forbids worker counter execution");
  assert.doesNotMatch(functionGrantGuard,
    /OR\s+NOT\s+pg_catalog\.has_function_privilege\('worksphere_worker',\s*'worksphere_rate_limit\.consume_rate_limit\(bytea,integer,integer\)',\s*'EXECUTE'\)/i);
  assert.match(functionGrantGuard,
    /OR\s+NOT\s+pg_catalog\.has_function_privilege\('worksphere_worker',\s*'worksphere_rate_limit\.prune_expired_rate_limits\(integer\)',\s*'EXECUTE'\)/i);
});

test("version 0016 rejects any migration filename other than the approved exact filename", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  await rm(path.join(directory, "0016_rate_limit_storage.sql"));
  await writeFile(path.join(directory, "0016_unapproved.sql"), "SELECT 1;\n");
  const fake = new FakePool({ historyTable: true, history });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } }), /approved rate-limit storage migration filename/);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("BEGIN")), false);
  assert.equal(fake.history.some(({ version }) => version === "0016"), false);
});

test("migration role membership query errors at migration 0016 fail closed before its transaction", async (t) => {
  const { directory, history } = await makeRateLimitMigrationFixture(t);
  const fake = new FakePool({ historyTable: true, history, failAt: "ROLE_MEMBERSHIP_QUERY" });
  const runner = useFakePool(t, fake);
  await assert.rejects(runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: directory, logger: { info() {} } }), /Could not verify the provisioned rate-limit owner role, membership, and schema/);
  assert.equal(fake.calls.some(({ sql }) => sql.includes("member_role.rolname IN ($1, $2)")), true);
  assert.equal(fake.calls.some(({ sql }) => sql === "BEGIN"), false);
  assert.equal(fake.history.some(({ version }) => version === "0016"), false);
  assert.match(fake.releases[0].message, /discard/);
});

test("numbered migrations load in order without modifying existing migrations", async () => {
  const migrations = await loadMigrations(migrationsDirectory);
  assert.ok(migrations.length >= 8);
  assert.deepEqual(migrations.slice(0, 8).map(({ name }) => name), [
    "0001_identity_and_tenants.sql",
    "0002_membership_access_policies.sql",
    "0003_global_user_sessions.sql",
    "0004_secure_runtime_access.sql",
    "0005_organization_discovery_platform_admin.sql",
    "0006_task_management.sql",
    "0007_organization_invitations_and_teams.sql",
    "0008_fix_accept_invitation_returning.sql"
  ]);
  for (let i = 1; i < migrations.length; i++) {
    assert.ok(Number(migrations[i].version) > Number(migrations[i - 1].version), `${migrations[i].name} must sort strictly after ${migrations[i - 1].name}`);
  }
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
  const expectedMigrations = await loadMigrations(migrationsDirectory);
  const fake = new FakePool();
  const runner = useFakePool(t, fake);
  const options = { connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } };
  const first = await runner(options);
  const second = await runner(options);
  assert.equal(first.applied.length, expectedMigrations.length);
  assert.equal(second.skipped.length, expectedMigrations.length);
  assert.equal(fake.history.length, expectedMigrations.length);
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
  const expectedMigrations = await loadMigrations(migrationsDirectory);
  const fake = new FakePool({ failAt: "COMMIT_AMBIGUOUS" });
  const runner = useFakePool(t, fake);
  const options = { connectionString: "postgres://localhost/db", migrationsDirectory, logger: { info() {} } };
  await assert.rejects(runner(options), /lost COMMIT response/);
  assert.equal(fake.history.length, 1, "the fake database persisted the migration and history row");
  assert.match(fake.releases[0].message, /discard/);
  assert.equal(fake.migrationBodies, 1);

  const later = await runner(options);
  assert.deepEqual(later.applied, expectedMigrations.slice(1).map(({ name }) => name));
  assert.ok(later.skipped.includes("0001_identity_and_tenants.sql"));
  assert.equal(fake.migrationBodies, 2, "the committed first migration was not replayed");
  assert.equal(fake.history.length, expectedMigrations.length);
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
  const expectedMigrations = await loadMigrations(migrationsDirectory);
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
  assert.deepEqual(later.applied, expectedMigrations.slice(3).map(({ name }) => name));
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

async function createTempMigDir(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "worksphere-neon-mig-"));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content, "utf8");
  }
  return dir;
}

test("migration runner accepts only the exact Neon bootstrap membership and rejects all other memberships", async (t) => {
  const dir = await createTempMigDir({ "0001_init.sql": "SELECT 1;" });
  const neonBootstrap = {
    member_role: "neondb_owner",
    granted_role: EXPECTED_ROLE,
    grantor_role: "cloud_admin",
    admin_option: true,
    inherit_option: false,
    set_option: false
  };

  try {
    const allowedPool = new FakePool({ extraRoleMemberships: [neonBootstrap] });
    const runAllowed = useFakePool(t, allowedPool);
    const res = await runAllowed({
      connectionString: "postgres://localhost/worksphere_runner_test",
      migrationsDirectory: dir,
      logger: { info() {} }
    });
    assert.equal(res.applied.length, 1);

    for (const bad of [
      { ...neonBootstrap, set_option: true },
      { ...neonBootstrap, inherit_option: true },
      { ...neonBootstrap, admin_option: false },
      { ...neonBootstrap, grantor_role: "neondb_owner" },
      { ...neonBootstrap, member_role: "other_user" },
      { ...neonBootstrap, granted_role: "worksphere_app" }
    ]) {
      const badPool = new FakePool({ extraRoleMemberships: [bad] });
      const runBad = useFakePool(t, badPool);
      await assert.rejects(() => runBad({
        connectionString: "postgres://localhost/worksphere_runner_test",
        migrationsDirectory: dir,
        logger: { info() {} }
      }), /Migrations through 0015 require the existing isolated worksphere_migrator role/);
    }

    const duplicatePool = new FakePool({ extraRoleMemberships: [neonBootstrap, neonBootstrap] });
    const runDup = useFakePool(t, duplicatePool);
    await assert.rejects(() => runDup({
      connectionString: "postgres://localhost/worksphere_runner_test",
      migrationsDirectory: dir,
      logger: { info() {} }
    }), /Migrations through 0015 require the existing isolated worksphere_migrator role/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("migration 0016 runner accepts exact Neon bootstrap membership alongside SET-only rate-limit owner membership", async (t) => {
  const dir = await createTempMigDir({ "0016_rate_limit_storage.sql": "CREATE TABLE worksphere_rate_limit.rate_limit_buckets (id int);" });
  const neonBootstrap = {
    member_role: "neondb_owner",
    granted_role: EXPECTED_ROLE,
    grantor_role: "cloud_admin",
    admin_option: true,
    inherit_option: false,
    set_option: false
  };

  try {
    const allowedPool = new FakePool({ extraRoleMemberships: [neonBootstrap] });
    const runAllowed = useFakePool(t, allowedPool);
    const res = await runAllowed({
      connectionString: "postgres://localhost/worksphere_runner_test",
      migrationsDirectory: dir,
      logger: { info() {} }
    });
    assert.equal(res.applied.length, 1);

    for (const bad of [
      { ...neonBootstrap, set_option: true },
      { ...neonBootstrap, inherit_option: true },
      { ...neonBootstrap, admin_option: false },
      { ...neonBootstrap, grantor_role: "neondb_owner" },
      { ...neonBootstrap, member_role: "other_user" }
    ]) {
      const badPool = new FakePool({ extraRoleMemberships: [bad] });
      const runBad = useFakePool(t, badPool);
      await assert.rejects(() => runBad({
        connectionString: "postgres://localhost/worksphere_runner_test",
        migrationsDirectory: dir,
        logger: { info() {} }
      }), /unexpected role memberships or delegation options/);
    }

    const dupPool = new FakePool({ extraRoleMemberships: [neonBootstrap, neonBootstrap] });
    const runDup = useFakePool(t, dupPool);
    await assert.rejects(() => runDup({
      connectionString: "postgres://localhost/worksphere_runner_test",
      migrationsDirectory: dir,
      logger: { info() {} }
    }), /unexpected role memberships or delegation options/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SQL migrations 0004, 0006, 0007, 0008, 0010, 0015, and 0016 consistently scope the Neon bootstrap exclusion", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of [
    "0004_secure_runtime_access.sql",
    "0006_task_management.sql",
    "0007_organization_invitations_and_teams.sql",
    "0008_fix_accept_invitation_returning.sql",
    "0010_worker_outbox_access.sql",
    "0015_attachments.sql",
    "0016_rate_limit_storage.sql"
  ]) {
    const sql = await readFile(path.join(migrationsDirectory, file), "utf8");
    assert.match(sql, /rolname = 'neondb_owner'/, `${file} must restrict member to neondb_owner`);
    assert.match(sql, /rolname = 'cloud_admin'/, `${file} must restrict grantor to cloud_admin`);
    assert.match(sql, /membership\.admin_option/, `${file} must require admin_option`);
    assert.match(sql, /NOT membership\.inherit_option/, `${file} must reject inherit_option=true`);
    assert.match(sql, /NOT membership\.set_option/, `${file} must reject set_option=true`);
    assert.match(sql, /COALESCE\(/, `${file} must guard NULL role lookups with COALESCE`);
  }
});

test("migration 0016 revokes migrator schema CREATE via SET LOCAL ROLE worksphere_rate_limit_owner and RESET ROLE", async () => {
  const migration = (await loadMigrations(migrationsDirectory)).find(({ version }) => version === "0016");
  assert.ok(migration, "migration 0016 must exist");
  assert.match(
    migration.sql,
    /SET LOCAL ROLE worksphere_rate_limit_owner;\s+REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator;\s+RESET ROLE;/
  );
  assert.doesNotThrow(() => unwrapMigrationTransaction(migration.sql, { allowRateLimitOwnerRevoke: true }));
});

test("migration role detector allows only the exact top-level 0016 rate-limit owner CREATE revocation", async (t) => {
  const approved = [
    "SET LOCAL ROLE worksphere_rate_limit_owner;",
    "REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator;",
    "RESET ROLE;"
  ].join("\n");
  assert.doesNotThrow(() => unwrapMigrationTransaction(approved, { allowRateLimitOwnerRevoke: true }));
  assert.throws(
    () => unwrapMigrationTransaction(approved, { allowRateLimitOwnerRevoke: false }),
    /role or session authorization changes/
  );

  const rejectedVariants = [
    "SET LOCAL ROLE worksphere_rate_limit_owner; RESET ROLE;",
    "SET ROLE worksphere_rate_limit_owner; REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator; RESET ROLE;",
    "SET LOCAL ROLE worksphere_app; REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator; RESET ROLE;",
    "SET LOCAL ROLE worksphere_rate_limit_owner; GRANT CREATE ON SCHEMA worksphere_rate_limit TO worksphere_migrator; RESET ROLE;",
    "SET LOCAL ROLE worksphere_rate_limit_owner; REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator;",
    "DO $body$ BEGIN SET LOCAL ROLE worksphere_rate_limit_owner; REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator; RESET ROLE; END $body$;"
  ];
  for (const sql of rejectedVariants) {
    assert.throws(
      () => unwrapMigrationTransaction(sql, { allowRateLimitOwnerRevoke: true }),
      /role or session authorization changes/
    );
  }

  const dir = await createTempMigDir({ "0015_bad_role.sql": approved });
  try {
    const fake = new FakePool();
    const runner = useFakePool(t, fake);
    await assert.rejects(
      () => runner({ connectionString: "postgres://localhost/worksphere_runner_test", migrationsDirectory: dir, logger: { info() {} } }),
      /role or session authorization changes/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
