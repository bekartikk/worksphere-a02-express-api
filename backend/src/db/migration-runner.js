import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { readdir, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import pg from "pg";
import { parse as parsePgConnectionString } from "pg-connection-string";
import { runClientTransaction } from "./transactions.js";
import { resolveExpectedDatabaseIdentityFromEnvironment, verifyDatabaseIdentity } from "./destination-identity.js";

const MIGRATION_LOCK_KEYS = Object.freeze([1464421964, 1]);
const HISTORY_SCHEMA = "worksphere_meta";
const HISTORY_TABLE = `${HISTORY_SCHEMA}.schema_migrations`;
const REQUIRED_MIGRATION_ROLE = "worksphere_migrator";
const { Pool } = pg;

async function verifyMigrationRole(client) {
  const result = await client.query(`
    SELECT current_user AS role_name, role.rolcanlogin, role.rolsuper, role.rolbypassrls,
           role.rolcreatedb, role.rolcreaterole, role.rolinherit, role.rolreplication
    FROM pg_catalog.pg_roles AS role
    WHERE role.rolname = current_user
  `);
  const role = result.rows?.[0];
  if (!role || role.role_name !== REQUIRED_MIGRATION_ROLE || role.rolcanlogin !== true ||
      role.rolsuper !== false || role.rolbypassrls !== false || role.rolcreatedb !== false ||
      role.rolcreaterole !== false || role.rolinherit !== false || role.rolreplication !== false) {
    throw new Error("The migration connection role is not the restricted worksphere_migrator role.");
  }
}

async function verifyMigrationRoleMemberships(client) {
  const result = await client.query(`
    SELECT
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members AS membership
        JOIN pg_catalog.pg_roles AS migrator ON migrator.oid = membership.member
        WHERE migrator.rolname = $1
      ) AS has_received_memberships,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members AS membership
        JOIN pg_catalog.pg_roles AS migrator ON migrator.oid = membership.roleid
        WHERE migrator.rolname = $1
      ) AS has_granted_memberships
  `, [REQUIRED_MIGRATION_ROLE]);
  const memberships = result.rows?.[0];
  if (!memberships || memberships.has_received_memberships !== false || memberships.has_granted_memberships !== false) {
    throw new Error("worksphere_migrator has unexpected role memberships.");
  }
}

export async function verifyMigrationConnection(client, expectedIdentity) {
  await verifyDatabaseIdentity(client, expectedIdentity);
  await verifyMigrationRole(client);
  await verifyMigrationRoleMemberships(client);
}

export function checksumMigration(sql) {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

function normalizedHost(host) {
  return String(host ?? "").replace(/^\[|\]$/g, "").toLowerCase();
}

function isLoopbackAddress(address) {
  const normalized = normalizedHost(address);
  return normalized === "::1" || (isIP(normalized) === 4 && normalized.startsWith("127."));
}

export async function resolveLoopbackDatabaseConfig(connectionString, { lookup = dnsLookup } = {}) {
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("MIGRATION_DATABASE_URL must be a valid PostgreSQL URL.");
  }

  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("MIGRATION_DATABASE_URL must use the PostgreSQL protocol.");
  }

  const hostname = normalizedHost(parsed.hostname);
  if (!hostname) throw new Error("MIGRATION_DATABASE_URL must specify a loopback host.");
  const routingOverrides = [...parsed.searchParams.keys()].some((key) =>
    ["host", "hostaddr", "connectionstring"].includes(key.toLowerCase())
  );
  if (routingOverrides) {
    throw new Error("Host-routing query parameters are not allowed in MIGRATION_DATABASE_URL.");
  }

  let driverConfig;
  try {
    driverConfig = parsePgConnectionString(connectionString);
  } catch {
    throw new Error("MIGRATION_DATABASE_URL could not be parsed by the PostgreSQL driver.");
  }
  if (normalizedHost(driverConfig.host) !== hostname) {
    throw new Error("The PostgreSQL driver's effective host does not match the URL hostname.");
  }

  let effectiveHost;
  if (hostname === "localhost") {
    let addresses;
    try {
      addresses = await lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new Error("Could not resolve localhost to a loopback address.");
    }
    if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(({ address }) => !isLoopbackAddress(address))) {
      throw new Error("localhost did not resolve exclusively to loopback addresses.");
    }
    effectiveHost = addresses[0].address;
  } else {
    if (!isLoopbackAddress(hostname)) {
      throw new Error("This migration runner only connects to loopback PostgreSQL hosts.");
    }
    effectiveHost = hostname;
  }

  const safeConfig = { ...driverConfig, host: effectiveHost };
  delete safeConfig.connectionString;
  delete safeConfig.hostaddr;
  safeConfig.options = "-c search_path=public";
  return Object.freeze(safeConfig);
}

function tokenizeMigrationSql(sql) {
  const statements = [];
  let statementTokens = [];
  let index = 0;

  const pushToken = (type, value, start, end) => {
    const token = { type, value, start, end };
    statementTokens.push(token);
  };

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (/\s/.test(char)) { index++; continue; }

    if (char === "-" && next === "-") {
      index += 2;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") index++;
      continue;
    }

    if (char === "/" && next === "*") {
      index += 2;
      let depth = 1;
      while (index < sql.length && depth > 0) {
        if (sql[index] === "/" && sql[index + 1] === "*") { depth++; index += 2; }
        else if (sql[index] === "*" && sql[index + 1] === "/") { depth--; index += 2; }
        else index++;
      }
      if (depth !== 0) throw new Error("Migration contains an unterminated block comment.");
      continue;
    }

    if (char === "'") {
      const start = index;
      const escapeString = index > 0 && /[eE]/.test(sql[index - 1]) &&
        (index < 2 || !/[A-Za-z0-9_$]/.test(sql[index - 2]));
      index++;
      let closed = false;
      while (index < sql.length) {
        if (escapeString && sql[index] === "\\") { index += 2; continue; }
        if (!escapeString && sql[index] === "\\" && sql[index + 1] === "'") {
          throw new Error("Migration contains an ambiguous backslash-escaped quote.");
        }
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") { index += 2; continue; }
          index++;
          closed = true;
          break;
        }
        index++;
      }
      if (!closed) throw new Error("Migration contains an unterminated string literal.");
      pushToken("literal", "", start, index);
      continue;
    }

    if (char === '"') {
      const start = index++;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === '"') {
          if (sql[index + 1] === '"') { index += 2; continue; }
          index++;
          closed = true;
          break;
        }
        index++;
      }
      if (!closed) throw new Error("Migration contains an unterminated quoted identifier.");
      pushToken("quoted-identifier", "", start, index);
      continue;
    }

    if (char === "$") {
      const delimiter = sql.slice(index).match(/^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u)?.[0];
      if (delimiter) {
        const start = index;
        const closeAt = sql.indexOf(delimiter, index + delimiter.length);
        if (closeAt === -1) throw new Error("Migration contains an unterminated dollar-quoted body.");
        index = closeAt + delimiter.length;
        pushToken("literal", "", start, index);
        continue;
      }
    }

    if (/[A-Za-z_\u0080-\uFFFF]/.test(char)) {
      const start = index++;
      while (index < sql.length && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[index])) index++;
      pushToken("word", sql.slice(start, index).toUpperCase(), start, index);
      continue;
    }

    if (char === ";") {
      if (statementTokens.length > 0) {
        statements.push({ tokens: statementTokens, start: statementTokens[0].start, end: index + 1 });
      }
      statementTokens = [];
      index++;
      continue;
    }

    pushToken("symbol", char, index, index + 1);
    index++;
  }

  if (statementTokens.length > 0) {
    statements.push({ tokens: statementTokens, start: statementTokens[0].start, end: sql.length });
  }
  return statements;
}

function transactionControlKind(statement) {
  const words = statement.tokens.filter((token) => token.type === "word").map((token) => token.value);
  const first = words[0];
  const second = words[1];
  if (["BEGIN", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE"].includes(first)) return first;
  if (first === "START" && second === "TRANSACTION") return "START TRANSACTION";
  if (first === "PREPARE" && second === "TRANSACTION") return "PREPARE TRANSACTION";
  if (first === "SET" && (second === "TRANSACTION" ||
      second === "SESSION" && words[2] === "CHARACTERISTICS" && words[3] === "AS" && words[4] === "TRANSACTION")) {
    return "SET TRANSACTION";
  }
  return null;
}

function isSupportedOuterBegin(statement) {
  const words = statement.tokens.filter((token) => token.type === "word").map((token) => token.value);
  return words.length === 1 && words[0] === "BEGIN";
}

function isSupportedOuterCommit(statement) {
  const words = statement.tokens.filter((token) => token.type === "word").map((token) => token.value);
  return words.length === 1 && words[0] === "COMMIT";
}

export function unwrapMigrationTransaction(sql) {
  const source = sql.replace(/^\uFEFF/, "");
  const statements = tokenizeMigrationSql(source);
  const controls = statements
    .map((statement, index) => ({ statement, index, kind: transactionControlKind(statement) }))
    .filter(({ kind }) => kind !== null);

  const first = statements[0];
  const last = statements.at(-1);
  const hasLeadingBegin = first ? isSupportedOuterBegin(first) : false;
  const hasTrailingCommit = last ? isSupportedOuterCommit(last) : false;
  const hasAnyLeadingBegin = first && transactionControlKind(first) !== null &&
    ["BEGIN", "START TRANSACTION"].includes(transactionControlKind(first));
  const hasAnyTrailingCommit = last && ["COMMIT", "END"].includes(transactionControlKind(last));

  if (hasAnyLeadingBegin !== hasAnyTrailingCommit) {
    throw new Error("Migration must have both supported outer BEGIN/COMMIT statements or neither.");
  }

  if (hasLeadingBegin && hasTrailingCommit) {
    if (controls.length !== 2 || controls[0].index !== 0 || controls[1].index !== statements.length - 1) {
      throw new Error("Migration contains embedded transaction-control statements.");
    }
    return `${source.slice(0, first.start)}${source.slice(first.end, last.start)}${source.slice(last.end)}`;
  }

  if (controls.length > 0) {
    throw new Error("Migration contains transaction-control statements; the runner owns the transaction.");
  }
  return source;
}

export async function loadMigrations(migrationsDirectory) {
  const entries = await readdir(migrationsDirectory, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && /^\d{4}_[a-z0-9_-]+\.sql$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) throw new Error("No numbered SQL migrations were found.");

  const migrations = await Promise.all(names.map(async (name) => {
    const sql = await readFile(path.join(migrationsDirectory, name), "utf8");
    return {
      version: name.slice(0, 4),
      name,
      sql,
      checksum: checksumMigration(sql)
    };
  }));
  const versions = new Set();
  for (const migration of migrations) {
    if (versions.has(migration.version)) {
      throw new Error(`Duplicate migration version ${migration.version}.`);
    }
    versions.add(migration.version);
  }
  return migrations;
}

async function hasLegacySchema(client) {
  const result = await client.query(`
    SELECT
      EXISTS (
        SELECT 1
        FROM pg_class AS relation
        JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
        WHERE relation.relname IN ('organizations', 'users', 'organization_memberships')
          AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND namespace.nspname NOT IN ('pg_catalog', 'information_schema', '${HISTORY_SCHEMA}')
      )
      OR to_regclass('public.user_sessions') IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM pg_type AS type
        JOIN pg_namespace AS namespace ON namespace.oid = type.typnamespace
        WHERE type.typname = 'membership_role'
          AND namespace.nspname NOT IN ('pg_catalog', 'information_schema', '${HISTORY_SCHEMA}')
      )
      OR EXISTS (
        SELECT 1 FROM pg_policies
        WHERE policyname IN (
          'organizations_tenant_isolation', 'memberships_tenant_isolation',
          'memberships_read_scope', 'memberships_insert_scope',
          'memberships_update_scope', 'memberships_delete_scope'
        )
      ) AS found
  `);
  return result.rows[0]?.found === true;
}

async function hasMigrationArtifacts(client, migration) {
  if (migration.version === "0001") return hasLegacySchema(client);

  if (migration.version === "0002") {
    const result = await client.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE policyname IN (
            'memberships_read_scope', 'memberships_insert_scope',
            'memberships_update_scope', 'memberships_delete_scope'
          )
      ) AS found
    `);
    return result.rows[0]?.found === true;
  }

  if (migration.version === "0003") {
    const result = await client.query(`
      SELECT to_regclass('public.user_sessions') IS NOT NULL AS found
    `);
    return result.rows[0]?.found === true;
  }

  return false;
}

function notifyMigrationArtifact(observer, event) {
  if (observer) observer(Object.freeze(event));
}

async function ensureHistoryTable(client, discardConnection, onMigrationArtifact) {
  const result = await client.query(`
    SELECT pg_catalog.to_regnamespace($1) AS history_schema,
           pg_catalog.to_regclass($2) AS history_table
  `, [HISTORY_SCHEMA, HISTORY_TABLE]);
  if (result.rows[0]?.history_table) return;
  if (result.rows[0]?.history_schema) {
    throw new Error("Migration history schema exists without its history table; refusing to adopt unexpected objects.");
  }

  if (await hasLegacySchema(client)) {
    throw new Error(
      "WorkSphere schema exists without migration history. Refusing to replay legacy migrations; verify and baseline it separately."
    );
  }

  let createdObjects;
  try {
    createdObjects = await runClientTransaction(client, async () => {
      await client.query(`CREATE SCHEMA ${HISTORY_SCHEMA}`);
      await client.query(`
        CREATE TABLE ${HISTORY_TABLE} (
          version CHAR(4) PRIMARY KEY,
          name TEXT NOT NULL,
          checksum CHAR(64) NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      const identity = await client.query(`
        SELECT namespace.oid::text AS schema_oid, relation.oid::text AS table_oid
        FROM pg_catalog.pg_namespace AS namespace
        JOIN pg_catalog.pg_class AS relation ON relation.relnamespace = namespace.oid
        WHERE namespace.nspname = $1 AND relation.relname = $2 AND relation.relkind = 'r'
      `, [HISTORY_SCHEMA, "schema_migrations"]);
      if (identity.rowCount !== 1) throw new Error("Created migration-history object identity could not be established.");
      return identity.rows[0];
    }, discardConnection);
  } catch (error) {
    notifyMigrationArtifact(onMigrationArtifact, { type: "history-creation-uncertain" });
    throw error;
  }
  notifyMigrationArtifact(onMigrationArtifact, {
    type: "history-created", schemaCreated: true, tableCreated: true,
    schemaOid: createdObjects.schema_oid, tableOid: createdObjects.table_oid
  });
}

async function runMigrationsOnPool({ pool, migrationsDirectory, logger = console, expectedIdentity, onMigrationArtifact }) {
  const migrations = await loadMigrations(migrationsDirectory);
  const client = await pool.connect();
  let lockAcquired = false;
  let releaseError;

  try {
    try {
      await verifyDatabaseIdentity(client, expectedIdentity);
      await verifyMigrationRole(client);
    } catch {
      releaseError = new Error("Migration destination identity could not be verified; discard the database connection.");
      throw new Error("Could not verify the provisioned local PostgreSQL destination and migration role.");
    }

    try {
      await verifyMigrationRoleMemberships(client);
    } catch (error) {
      releaseError = new Error("Migration role membership state could not be verified; discard the database connection.");
      if (error?.message === "worksphere_migrator has unexpected role memberships.") throw error;
      throw new Error("Could not verify worksphere_migrator role memberships.");
    }

    try {
      await client.query("SELECT pg_advisory_lock($1, $2)", MIGRATION_LOCK_KEYS);
      lockAcquired = true;
    } catch (error) {
      releaseError = new Error("Could not confirm migration lock state; discard the database connection.");
      throw error;
    }

    await ensureHistoryTable(client, () => {
      releaseError = new Error("Migration history rollback failed; discard the database connection.");
    }, onMigrationArtifact);

    const history = await client.query(
      `SELECT version, name, checksum FROM ${HISTORY_TABLE} ORDER BY version`
    );
    const applied = new Map(history.rows.map((row) => [row.version.trim(), row]));
    const currentVersions = new Set(migrations.map((migration) => migration.version));

    for (const row of history.rows) {
      const version = row.version.trim();
      const localMigration = migrations.find((migration) => migration.version === version);
      if (!currentVersions.has(version)) {
        throw new Error(`Database has migration ${version}, which is missing from this checkout.`);
      }
      if (row.checksum.trim() !== localMigration.checksum) {
        throw new Error(`Checksum mismatch for applied migration ${localMigration.name}.`);
      }
    }

    if (applied.size === 0 && await hasLegacySchema(client)) {
      throw new Error(
        "WorkSphere schema exists without migration history. Refusing to replay legacy migrations; verify and baseline it separately."
      );
    }

    const appliedNow = [];
    const skipped = [];
    for (const migration of migrations) {
      const existing = applied.get(migration.version);
      if (existing) {
        if (existing.checksum.trim() !== migration.checksum) {
          throw new Error(`Checksum mismatch for applied migration ${migration.name}.`);
        }
        skipped.push(migration.name);
        continue;
      }

      if (await hasMigrationArtifacts(client, migration)) {
        throw new Error(
          `Artifacts for ${migration.name} already exist without a history record. Refusing to run it again.`
        );
      }

      try {
        await runClientTransaction(client, async () => {
          await client.query(unwrapMigrationTransaction(migration.sql));
          await client.query(
            `INSERT INTO ${HISTORY_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`,
            [migration.version, migration.name, migration.checksum]
          );
        }, () => {
          releaseError = new Error("Migration transaction state is uncertain; discard the database connection.");
        });
      } catch (error) {
        notifyMigrationArtifact(onMigrationArtifact, {
          type: "migration-uncertain", version: migration.version, name: migration.name
        });
        throw error;
      }

      applied.set(migration.version, migration);
      appliedNow.push(migration.name);
      notifyMigrationArtifact(onMigrationArtifact, {
        type: "migration-applied", version: migration.version, name: migration.name,
        checksum: migration.checksum
      });
      logger.info?.(`Applied migration ${migration.name}`);
    }

    return { applied: appliedNow, skipped };
  } finally {
    if (lockAcquired) {
      try {
        const unlocked = await client.query("SELECT pg_advisory_unlock($1, $2)", MIGRATION_LOCK_KEYS);
        if (unlocked.rows[0]?.pg_advisory_unlock === false) {
          releaseError = new Error("PostgreSQL migration lock was not released.");
        }
      } catch {
        // Destroy the pooled connection so its session-level lock cannot be reused.
        releaseError = new Error("Could not release PostgreSQL migration lock.");
      }
    }
    client.release(releaseError);
  }
}

export async function runMigrations(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("runMigrations expects a configuration object.");
  }
  if (["pool", "createPool", "connectionConfig", "expectedDatabase", "expectedRole"].some((key) => Object.hasOwn(options, key))) {
    throw new Error("runMigrations accepts a connectionString only; pool, connection, and expected-target injection are not supported.");
  }
  const { connectionString, migrationsDirectory, logger = console, onMigrationArtifact } = options;
  if (onMigrationArtifact !== undefined && typeof onMigrationArtifact !== "function") {
    throw new Error("onMigrationArtifact must be a synchronous observer function.");
  }
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    throw new Error("A validated local MIGRATION_DATABASE_URL is required.");
  }
  const expectedDatabase = process.env.WORKSPHERE_EXPECTED_DATABASE;
  const expectedRole = process.env.WORKSPHERE_EXPECTED_MIGRATION_ROLE;
  if (typeof expectedDatabase !== "string" || !expectedDatabase || expectedDatabase.trim() !== expectedDatabase) {
    throw new Error("Set WORKSPHERE_EXPECTED_DATABASE to the exact expected local database name.");
  }
  if (typeof expectedRole !== "string" || !expectedRole || expectedRole.trim() !== expectedRole) {
    throw new Error("Set WORKSPHERE_EXPECTED_MIGRATION_ROLE to the exact expected local migration role.");
  }
  if (expectedRole !== REQUIRED_MIGRATION_ROLE) {
    throw new Error("WORKSPHERE_EXPECTED_MIGRATION_ROLE must be exactly worksphere_migrator.");
  }
  const expectedIdentity = resolveExpectedDatabaseIdentityFromEnvironment({
    databaseName: expectedDatabase,
    roleName: expectedRole
  });
  const connectionConfig = await resolveLoopbackDatabaseConfig(connectionString);
  const pool = new Pool(connectionConfig);
  try {
    return await runMigrationsOnPool({ pool, migrationsDirectory, logger, expectedIdentity, onMigrationArtifact });
  } finally {
    await pool.end();
  }
}
