import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { readdir, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import pg from "pg";
import { parse as parsePgConnectionString } from "pg-connection-string";
import { runClientTransaction } from "./transactions.js";
import {
  resolveExpectedDatabaseIdentityFromEnvironment,
  resolveExpectedRemoteDatabaseIdentityFromEnvironment,
  resolveExpectedRemoteHostname,
  verifyDatabaseIdentity,
  verifyRemoteDatabaseIdentity
} from "./destination-identity.js";

const MIGRATION_LOCK_KEYS = Object.freeze([1464421964, 1]);
const HISTORY_SCHEMA = "worksphere_meta";
const HISTORY_TABLE = `${HISTORY_SCHEMA}.schema_migrations`;
const REQUIRED_MIGRATION_ROLE = "worksphere_migrator";
const RATE_LIMIT_OWNER_ROLE = "worksphere_rate_limit_owner";
const RATE_LIMIT_OWNER_MIGRATION = Object.freeze({
  version: "0016",
  name: "0016_rate_limit_storage.sql"
});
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

function isAllowedNeonBootstrapMembership(row, allowedGrantedRoles) {
  return Boolean(
    row &&
    row.member_role === "neondb_owner" &&
    row.grantor_role === "cloud_admin" &&
    allowedGrantedRoles.has(row.granted_role) &&
    row.admin_option === true &&
    row.inherit_option === false &&
    row.set_option === false
  );
}

async function verifyMigrationRoleMemberships(client) {
  const result = await client.query(`
    SELECT member_role.rolname AS member_role, granted_role.rolname AS granted_role,
           grantor_role.rolname AS grantor_role,
           membership.admin_option, membership.inherit_option, membership.set_option
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
    JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = membership.grantor
    WHERE member_role.rolname IN ($1, $2) OR granted_role.rolname IN ($1, $2)
  `, [REQUIRED_MIGRATION_ROLE, RATE_LIMIT_OWNER_ROLE]);
  const allowedBootstrapRoles = new Set([REQUIRED_MIGRATION_ROLE]);
  const bootstrapRows = (result.rows ?? []).filter((row) =>
    isAllowedNeonBootstrapMembership(row, allowedBootstrapRoles)
  );
  const memberships = (result.rows ?? []).filter((row) =>
    !isAllowedNeonBootstrapMembership(row, allowedBootstrapRoles)
  );
  const expected = memberships.length === 1 ? memberships[0] : null;
  if (bootstrapRows.length > 1 || !expected || expected.member_role !== REQUIRED_MIGRATION_ROLE ||
      expected.granted_role !== RATE_LIMIT_OWNER_ROLE || expected.admin_option !== false ||
      expected.inherit_option !== false || expected.set_option !== true) {
    throw new Error("Migration roles have unexpected role memberships or delegation options.");
  }
}

async function verifyNoLegacyMigrationRoleMemberships(client) {
  const result = await client.query(`
    SELECT member_role.rolname AS member_role, granted_role.rolname AS granted_role,
           grantor_role.rolname AS grantor_role,
           membership.admin_option, membership.inherit_option, membership.set_option
    FROM pg_catalog.pg_auth_members AS membership
    JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
    JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
    LEFT JOIN pg_catalog.pg_roles AS grantor_role ON grantor_role.oid = membership.grantor
    WHERE member_role.rolname = $1 OR granted_role.rolname = $1
  `, [REQUIRED_MIGRATION_ROLE]);
  const allowedBootstrapRoles = new Set([REQUIRED_MIGRATION_ROLE]);
  const rows = result.rows ?? [];
  const unexpected = rows.filter((row) => !isAllowedNeonBootstrapMembership(row, allowedBootstrapRoles));
  if (unexpected.length > 0 || rows.length > 1) {
    throw new Error("worksphere_migrator has unexpected role memberships.");
  }
}

async function verifyRateLimitOwnerRole(client) {
  const result = await client.query(`
    SELECT role.rolname AS role_name, role.rolcanlogin, role.rolsuper, role.rolbypassrls,
           role.rolcreatedb, role.rolcreaterole, role.rolinherit, role.rolreplication
    FROM pg_catalog.pg_roles AS role
    WHERE role.rolname = $1
  `, [RATE_LIMIT_OWNER_ROLE]);
  const role = result.rows?.[0];
  if (!role || role.role_name !== RATE_LIMIT_OWNER_ROLE || role.rolcanlogin !== false ||
      role.rolsuper !== false || role.rolbypassrls !== false || role.rolcreatedb !== false ||
      role.rolcreaterole !== false || role.rolinherit !== false || role.rolreplication !== false) {
    throw new Error("The rate-limit owner role is not the restricted NOLOGIN worksphere_rate_limit_owner role.");
  }
}

async function verifyRateLimitOwnerPrerequisites(client) {
  await verifyRateLimitOwnerRole(client);
  await verifyMigrationRoleMemberships(client);
  const result = await client.query(`
    SELECT namespace.nspowner = owner.oid AS schema_owner_matches,
           pg_catalog.has_schema_privilege('worksphere_migrator', namespace.oid, 'USAGE') AS migrator_usage,
           pg_catalog.has_schema_privilege('worksphere_migrator', namespace.oid, 'CREATE') AS migrator_create,
           pg_catalog.has_schema_privilege(owner.oid, namespace.oid, 'CREATE') AS owner_create,
           pg_catalog.has_schema_privilege('worksphere_app', namespace.oid, 'USAGE') AS app_usage,
           pg_catalog.has_schema_privilege('worksphere_app', namespace.oid, 'CREATE') AS app_create,
           pg_catalog.has_schema_privilege('worksphere_authn', namespace.oid, 'USAGE') AS authn_usage,
           pg_catalog.has_schema_privilege('worksphere_authn', namespace.oid, 'CREATE') AS authn_create,
           pg_catalog.has_schema_privilege('worksphere_worker', namespace.oid, 'USAGE') AS worker_usage,
           pg_catalog.has_schema_privilege('worksphere_worker', namespace.oid, 'CREATE') AS worker_create,
           EXISTS (
             SELECT 1
             FROM pg_catalog.aclexplode(coalesce(namespace.nspacl,
                   pg_catalog.acldefault('n', namespace.nspowner))) AS privilege
             WHERE privilege.grantee = 0 AND privilege.privilege_type IN ('USAGE', 'CREATE')
           ) OR EXISTS (
             SELECT 1
             FROM pg_catalog.aclexplode(coalesce(namespace.nspacl,
                   pg_catalog.acldefault('n', namespace.nspowner))) AS privilege
             WHERE privilege.grantee NOT IN (
               owner.oid,
               (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator'),
               (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app'),
               (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn'),
               (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_worker')
             )
           ) AS unexpected_schema_acl
    FROM pg_catalog.pg_namespace AS namespace
    JOIN pg_catalog.pg_roles AS owner ON owner.rolname = $1
    WHERE namespace.nspname = $2
  `, [RATE_LIMIT_OWNER_ROLE, "worksphere_rate_limit"]);
  const schema = result.rows?.[0];
  if (!schema || schema.schema_owner_matches !== true || schema.migrator_usage !== true ||
      schema.migrator_create !== true || schema.owner_create !== true || schema.app_usage !== true ||
      schema.app_create !== false || schema.authn_usage !== true || schema.authn_create !== false ||
      schema.worker_usage !== true || schema.worker_create !== false || schema.unexpected_schema_acl !== false) {
    throw new Error("The provisioned rate-limit schema owner and temporary grants could not be verified.");
  }
}

async function verifyRateLimitOwnerInstalled(client) {
  await verifyRateLimitOwnerRole(client);
  await verifyMigrationRoleMemberships(client);
  const result = await client.query(`
    SELECT namespace.nspowner = owner.oid AS schema_owner_matches,
           pg_catalog.has_schema_privilege('worksphere_migrator', namespace.oid, 'USAGE') AS migrator_usage,
           pg_catalog.has_schema_privilege('worksphere_migrator', namespace.oid, 'CREATE') AS migrator_create
    FROM pg_catalog.pg_namespace AS namespace
    JOIN pg_catalog.pg_roles AS owner ON owner.rolname = $1
    WHERE namespace.nspname = $2
  `, [RATE_LIMIT_OWNER_ROLE, "worksphere_rate_limit"]);
  const schema = result.rows?.[0];
  if (!schema || schema.schema_owner_matches !== true || schema.migrator_usage !== true ||
      schema.migrator_create !== false) {
    throw new Error("Installed rate-limit schema ownership or migrator privileges are unexpected.");
  }
}

export async function verifyMigrationConnection(client, expectedIdentity) {
  await verifyDatabaseIdentity(client, expectedIdentity);
  await verifyMigrationRole(client);
  const historyExists = await client.query("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS found", [HISTORY_TABLE]);
  let appliedRateLimitMigration = false;
  if (historyExists.rows?.[0]?.found === true) {
    const ledger = await client.query(`
      SELECT 1 FROM ${HISTORY_TABLE} WHERE version = '0016' AND name = $1
    `, [RATE_LIMIT_OWNER_MIGRATION.name]);
    appliedRateLimitMigration = ledger.rowCount === 1;
  }
  if (appliedRateLimitMigration) {
    await verifyRateLimitOwnerInstalled(client);
  } else {
    await verifyNoLegacyMigrationRoleMemberships(client);
  }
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

function isNeonPooledHostname(hostname) {
  const labels = normalizedHost(hostname).replace(/\.$/u, "").split(".");
  return labels.length >= 3 && labels.at(-2) === "neon" && labels.at(-1) === "tech" &&
    labels[0].endsWith("-pooler");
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

function decodeEscapeString(value) {
  let decoded = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char !== "\\") {
      decoded += char;
      continue;
    }
    const next = value[++index];
    if (next === undefined) throw new Error("Migration contains an incomplete escape string.");
    if (next === "\n") continue;
    if (next === "\r") {
      if (value[index + 1] === "\n") index++;
      continue;
    }
    const simpleEscapes = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\x0b", "\\": "\\", "'": "'", '"': '"' };
    if (Object.hasOwn(simpleEscapes, next)) {
      decoded += simpleEscapes[next];
      continue;
    }
    if (/[0-7]/.test(next)) {
      let digits = next;
      while (digits.length < 3 && /[0-7]/.test(value[index + 1] ?? "")) digits += value[++index];
      decoded += String.fromCodePoint(Number.parseInt(digits, 8));
      continue;
    }
    if (next === "x") {
      const digits = value.slice(index + 1).match(/^[0-9a-f]{1,2}/i)?.[0];
      if (!digits) { decoded += "x"; continue; }
      index += digits.length;
      decoded += String.fromCodePoint(Number.parseInt(digits, 16));
      continue;
    }
    if (next === "u" || next === "U") {
      const count = next === "u" ? 4 : 8;
      const digits = value.slice(index + 1, index + 1 + count);
      if (digits.length !== count || !new RegExp(`^[0-9a-f]{${count}}$`, "i").test(digits)) {
        throw new Error("Migration contains an invalid Unicode escape string.");
      }
      const codePoint = Number.parseInt(digits, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        throw new Error("Migration contains an invalid Unicode escape string.");
      }
      index += count;
      decoded += String.fromCodePoint(codePoint);
      continue;
    }
    decoded += next;
  }
  return decoded;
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
      const literalValue = sql.slice(start + 1, index - 1).replace(/''/g, "'");
      pushToken("literal", escapeString ? decodeEscapeString(literalValue) : literalValue, start, index);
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
      pushToken("quoted-identifier", sql.slice(start + 1, index - 1).replace(/""/g, '"'), start, index);
      continue;
    }

    if (char === "$") {
      const delimiter = sql.slice(index).match(/^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u)?.[0];
      if (delimiter) {
        const start = index;
        const closeAt = sql.indexOf(delimiter, index + delimiter.length);
        if (closeAt === -1) throw new Error("Migration contains an unterminated dollar-quoted body.");
        index = closeAt + delimiter.length;
        pushToken("dollar-literal", sql.slice(start + delimiter.length, closeAt), start, index);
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

function sqlIdentifier(token) {
  return token && ["word", "quoted-identifier"].includes(token.type)
    ? token.value.toLowerCase()
    : null;
}

function roleChangeAt(tokens, index) {
  const command = sqlIdentifier(tokens[index]);
  const first = sqlIdentifier(tokens[index + 1]);
  const second = sqlIdentifier(tokens[index + 2]);

  if (command === "reset") {
    return ["role", "session_authorization", "all"].includes(first) ||
      first === "session" && second === "authorization";
  }
  if (command !== "set") return false;
  if (first === "session" && second === "authorization") return true;

  let targetIndex = index + 1;
  if (["local", "session"].includes(first)) targetIndex++;
  const target = sqlIdentifier(tokens[targetIndex]);
  const following = sqlIdentifier(tokens[targetIndex + 1]);
  return target === "role" || target === "session_authorization" ||
    target === "session" && following === "authorization";
}

function commandStartIndices(tokens, inExecutableBody) {
  const starts = new Set([0]);
  if (!inExecutableBody) {
    let functionStart = 1;
    if (sqlIdentifier(tokens[functionStart]) === "or" && sqlIdentifier(tokens[functionStart + 1]) === "replace") functionStart += 2;
    if (["temp", "temporary"].includes(sqlIdentifier(tokens[functionStart]))) functionStart++;
    if (sqlIdentifier(tokens[0]) === "create" && ["function", "procedure"].includes(sqlIdentifier(tokens[functionStart]))) {
      for (let index = functionStart + 1; index + 1 < tokens.length; index++) {
        if (sqlIdentifier(tokens[index]) === "begin" && sqlIdentifier(tokens[index + 1]) === "atomic") starts.add(index + 2);
      }
    }
    return starts;
  }
  for (let index = 1; index < tokens.length; index++) {
    if (["begin", "then", "else", "loop", "do"].includes(sqlIdentifier(tokens[index - 1]))) {
      starts.add(index);
    }
  }
  return starts;
}

function executableBodyTokens(statement) {
  const tokens = statement.tokens;
  const first = sqlIdentifier(tokens[0]);
  if (first === "do") {
    let bodyIndex = 1;
    let language = "plpgsql";
    if (sqlIdentifier(tokens[bodyIndex]) === "language") {
      language = sqlIdentifier(tokens[bodyIndex + 1]);
      bodyIndex += 2;
    }
    if (language !== "plpgsql") {
      throw new Error("Migration contains a DO block language whose role behavior cannot be classified.");
    }
    const body = tokens[bodyIndex];
    if (bodyIndex !== tokens.length - 1 || !["literal", "dollar-literal"].includes(body?.type)) {
      throw new Error("Migration contains a DO block body whose execution form cannot be classified.");
    }
    return { body, language };
  }
  if (first !== "create") return null;

  let cursor = 1;
  if (sqlIdentifier(tokens[cursor]) === "or" && sqlIdentifier(tokens[cursor + 1]) === "replace") cursor += 2;
  if (["temp", "temporary"].includes(sqlIdentifier(tokens[cursor]))) cursor++;
  if (!["function", "procedure"].includes(sqlIdentifier(tokens[cursor]))) return null;

  const languageIndex = tokens.findIndex((token, index) => index > cursor && sqlIdentifier(token) === "language");
  const language = languageIndex >= 0 ? sqlIdentifier(tokens[languageIndex + 1]) : null;
  if (!language || !["sql", "plpgsql"].includes(language)) {
    throw new Error("Migration contains a function language whose role behavior cannot be classified.");
  }

  const asIndex = tokens.findIndex((token, index) => index > cursor && sqlIdentifier(token) === "as");
  if (asIndex < 0) {
    throw new Error("Migration contains a function body form whose execution path cannot be classified.");
  }
  let bodyIndex = asIndex + 1;
  if (sqlIdentifier(tokens[bodyIndex]) === "u" && tokens[bodyIndex + 1]?.value === "&") {
    throw new Error("Migration contains a Unicode-escaped function body that cannot be classified safely.");
  }
  if (sqlIdentifier(tokens[bodyIndex]) === "e") bodyIndex++;
  const body = tokens[bodyIndex];
  if (bodyIndex !== tokens.length - 1 || !["literal", "dollar-literal"].includes(body?.type)) {
    throw new Error("Migration contains a function body form whose execution path cannot be classified.");
  }
  return { body, language };
}

function hasSetConfigRoleChange(tokens) {
  for (let index = 0; index < tokens.length; index++) {
    if (sqlIdentifier(tokens[index]) !== "set_config" || tokens[index + 1]?.value !== "(") continue;
    let argumentIndex = index + 2;
    if (sqlIdentifier(tokens[argumentIndex]) === "e") argumentIndex++;
    const setting = tokens[argumentIndex];
    const comma = tokens[argumentIndex + 1];
    if (!["literal", "dollar-literal"].includes(setting?.type) || comma?.value !== ",") {
      return true;
    }
    if (["role", "session_authorization"].includes(setting.value.trim().toLowerCase())) return true;
  }
  return false;
}

function isApprovedRateLimitOwnerRevokeSequence(statements, index) {
  if (index + 2 >= statements.length) return false;
  const expected = [
    ["set", "local", "role", "worksphere_rate_limit_owner"],
    ["revoke", "create", "on", "schema", "worksphere_rate_limit", "from", "worksphere_migrator"],
    ["reset", "role"]
  ];
  return expected.every((words, offset) => {
    const tokens = statements[index + offset].tokens;
    return tokens.length === words.length && words.every((word, tokenIndex) => sqlIdentifier(tokens[tokenIndex]) === word);
  });
}

function hasMigrationRoleControl(sql, { inExecutableBody = false, depth = 0, allowRateLimitOwnerRevoke = true } = {}) {
  if (depth > 32) throw new Error("Migration SQL nesting exceeds the role-analysis limit.");
  const statements = tokenizeMigrationSql(sql);
  for (let statementIndex = 0; statementIndex < statements.length; statementIndex++) {
    const statement = statements[statementIndex];
    if (!inExecutableBody && depth === 0 && allowRateLimitOwnerRevoke &&
        isApprovedRateLimitOwnerRevokeSequence(statements, statementIndex)) {
      statementIndex += 2;
      continue;
    }
    // Classify executable bodies before scanning surrounding tokens. Otherwise
    // an opaque body can be misreported as a directly detected role change.
    const executableBody = executableBodyTokens(statement);
    const starts = commandStartIndices(statement.tokens, inExecutableBody);
    if (inExecutableBody && statement.tokens.some((token) => token.type === "word" && token.value === "EXECUTE")) {
      throw new Error("Migration contains dynamic SQL whose role behavior cannot be classified safely.");
    }
    for (const index of starts) {
      const command = sqlIdentifier(statement.tokens[index]);
      if (roleChangeAt(statement.tokens, index)) return true;
    }
    if (hasSetConfigRoleChange(statement.tokens)) return true;

    if (executableBody && hasMigrationRoleControl(executableBody.body.value, { inExecutableBody: true, depth: depth + 1, allowRateLimitOwnerRevoke: false })) return true;
  }
  return false;
}

function isSupportedOuterBegin(statement) {
  const words = statement.tokens.filter((token) => token.type === "word").map((token) => token.value);
  return words.length === 1 && words[0] === "BEGIN";
}

function isSupportedOuterCommit(statement) {
  const words = statement.tokens.filter((token) => token.type === "word").map((token) => token.value);
  return words.length === 1 && words[0] === "COMMIT";
}

export function unwrapMigrationTransaction(sql, { allowRateLimitOwnerRevoke = true } = {}) {
  const source = sql.replace(/^\uFEFF/, "");
  const statements = tokenizeMigrationSql(source);
  if (hasMigrationRoleControl(source, { allowRateLimitOwnerRevoke })) {
    throw new Error("Migration contains role or session authorization changes; the runner owns migration role delegation.");
  }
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

  if (migration.version === RATE_LIMIT_OWNER_MIGRATION.version) {
    const result = await client.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'worksphere_rate_limit'
          AND relation.relkind IN ('r', 'p', 'i', 'S', 'v', 'm', 'f')
      ) OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc AS function_record
        JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = function_record.pronamespace
        WHERE namespace.nspname = 'worksphere_rate_limit'
      ) OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_type AS type_record
        JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = type_record.typnamespace
        WHERE namespace.nspname = 'worksphere_rate_limit'
      ) AS found
    `);
    return result.rows?.[0]?.found === true;
  }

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

export function classifyRateLimitMigrationRecovery() {
  // The catalog probe below is diagnostic, not exhaustive: it does not fingerprint
  // executable definitions and every relevant object property. Never infer a safe
  // retry or committed state from this partial inventory.
  return "operator-review";
}

/**
 * The current catalog query is intentionally diagnostic only. It does not verify
 * definitions, argument modes/defaults, index expressions, complete ACLs, or all
 * PostgreSQL object classes. Without that proof neither an empty nor expected
 * recovery state is safe to classify automatically.
 */
export function classifyRateLimitMigrationInventory(_inventory) {
  return "incomplete";
}

// Read-only diagnostic snapshot only. The recovery classifier intentionally does
// not treat this partial catalog query as proof of an empty or expected schema.
const RATE_LIMIT_RECOVERY_INVENTORY_SQL = `
  WITH target_schema AS (
    SELECT namespace.oid, namespace.nspowner, namespace.nspacl
    FROM pg_catalog.pg_namespace AS namespace WHERE namespace.nspname = $1
  ), roles AS (
    SELECT (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $2) AS owner_oid,
           (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator') AS migrator_oid,
           (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app') AS app_oid,
           (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn') AS authn_oid,
           (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_worker') AS worker_oid
  )
  SELECT
    EXISTS (SELECT 1 FROM target_schema) AS schema_exists,
    coalesce((SELECT nspowner = roles.owner_oid FROM target_schema CROSS JOIN roles), false) AS owner_matches,
    coalesce(pg_catalog.has_schema_privilege($2::name, $1::name, 'USAGE'), false) AS owner_usage,
    coalesce(pg_catalog.has_schema_privilege($2::name, $1::name, 'CREATE'), false) AS owner_create,
    coalesce(pg_catalog.has_schema_privilege('worksphere_migrator'::name, $1::name, 'USAGE'), false) AS migrator_usage,
    coalesce(pg_catalog.has_schema_privilege('worksphere_migrator'::name, $1::name, 'CREATE'), false) AS migrator_create,
    coalesce(pg_catalog.has_schema_privilege('worksphere_app'::name, $1::name, 'USAGE'), false) AS app_usage,
    coalesce(pg_catalog.has_schema_privilege('worksphere_app'::name, $1::name, 'CREATE'), false) AS app_create,
    coalesce(pg_catalog.has_schema_privilege('worksphere_authn'::name, $1::name, 'USAGE'), false) AS authn_usage,
    coalesce(pg_catalog.has_schema_privilege('worksphere_authn'::name, $1::name, 'CREATE'), false) AS authn_create,
    coalesce(pg_catalog.has_schema_privilege('worksphere_worker'::name, $1::name, 'USAGE'), false) AS worker_usage,
    coalesce(pg_catalog.has_schema_privilege('worksphere_worker'::name, $1::name, 'CREATE'), false) AS worker_create,
    EXISTS (SELECT 1 FROM target_schema CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(target_schema.nspacl, pg_catalog.acldefault('n', target_schema.nspowner))) acl
      WHERE acl.grantee = 0 AND acl.privilege_type IN ('USAGE', 'CREATE')) AS public_access,
    EXISTS (SELECT 1 FROM target_schema CROSS JOIN roles CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(target_schema.nspacl, pg_catalog.acldefault('n', target_schema.nspowner))) acl
      WHERE acl.grantee NOT IN (roles.owner_oid, roles.migrator_oid, roles.app_oid, roles.authn_oid, roles.worker_oid)) AS unexpected_acl,
    EXISTS (SELECT 1 FROM target_schema CROSS JOIN roles CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(target_schema.nspacl, pg_catalog.acldefault('n', target_schema.nspowner))) acl
      WHERE acl.is_grantable AND acl.grantee <> roles.owner_oid) AS grantable_acl,
    coalesce((SELECT jsonb_agg(jsonb_build_object('name', relation.relname, 'kind', relation.relkind,
      'owner', pg_catalog.pg_get_userbyid(relation.relowner), 'rowSecurity', relation.relrowsecurity,
      'forceRowSecurity', relation.relforcerowsecurity, 'primaryIndex', index_record.indisprimary,
      'indexValid', index_record.indisvalid, 'indexReady', index_record.indisready) ORDER BY relation.relname)
      FROM pg_catalog.pg_class relation JOIN target_schema ON relation.relnamespace = target_schema.oid
      LEFT JOIN pg_catalog.pg_index index_record ON index_record.indexrelid = relation.oid), '[]'::jsonb) AS relations,
    coalesce((SELECT jsonb_agg(jsonb_build_object('identity', function_record.proname || '(' ||
      pg_catalog.oidvectortypes(function_record.proargtypes) || ')', 'owner', pg_catalog.pg_get_userbyid(function_record.proowner),
      'securityDefiner', function_record.prosecdef, 'language', language_record.lanname,
      'volatility', function_record.provolatile, 'returnType', pg_catalog.format_type(function_record.prorettype, NULL),
      'config', function_record.proconfig) ORDER BY function_record.proname)
      FROM pg_catalog.pg_proc function_record JOIN target_schema ON function_record.pronamespace = target_schema.oid
      JOIN pg_catalog.pg_language language_record ON language_record.oid = function_record.prolang), '[]'::jsonb) AS functions,
    coalesce((SELECT jsonb_agg(jsonb_build_object('name', type_record.typname, 'kind', type_record.typtype,
      'owner', pg_catalog.pg_get_userbyid(type_record.typowner)) ORDER BY type_record.typname)
      FROM pg_catalog.pg_type type_record JOIN target_schema ON type_record.typnamespace = target_schema.oid), '[]'::jsonb) AS types,
    coalesce((SELECT jsonb_agg(jsonb_build_object('identity', attribute.attname || ':' ||
      pg_catalog.format_type(attribute.atttypid, attribute.atttypmod), 'notNull', attribute.attnotnull,
      'hasAcl', attribute.attacl IS NOT NULL) ORDER BY attribute.attname)
      FROM pg_catalog.pg_attribute attribute JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid
      JOIN target_schema ON relation.relnamespace = target_schema.oid
      WHERE relation.relname = 'rate_limit_buckets' AND attribute.attnum > 0 AND NOT attribute.attisdropped), '[]'::jsonb) AS columns,
    coalesce((SELECT jsonb_agg(jsonb_build_object('name', constraint_record.conname, 'validated', constraint_record.convalidated,
      'kind', constraint_record.contype) ORDER BY constraint_record.conname)
      FROM pg_catalog.pg_constraint constraint_record JOIN pg_catalog.pg_class relation ON relation.oid = constraint_record.conrelid
      JOIN target_schema ON relation.relnamespace = target_schema.oid), '[]'::jsonb) AS constraints,
    coalesce((SELECT jsonb_agg(jsonb_build_object('name', policy.polname, 'command', policy.polcmd,
      'roles', ARRAY(SELECT role.rolname FROM pg_catalog.pg_roles role WHERE role.oid = ANY(policy.polroles)),
      'using', pg_catalog.pg_get_expr(policy.polqual, policy.polrelid),
      'check', pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid)) ORDER BY policy.polname)
      FROM pg_catalog.pg_policy policy JOIN pg_catalog.pg_class relation ON relation.oid = policy.polrelid
      JOIN target_schema ON relation.relnamespace = target_schema.oid), '[]'::jsonb) AS policies,
    coalesce((SELECT jsonb_agg(trigger_record.tgname ORDER BY trigger_record.tgname)
      FROM pg_catalog.pg_trigger trigger_record JOIN pg_catalog.pg_class relation ON relation.oid = trigger_record.tgrelid
      JOIN target_schema ON relation.relnamespace = target_schema.oid), '[]'::jsonb) AS triggers,
    coalesce((SELECT jsonb_agg(rule.rulename ORDER BY rule.rulename)
      FROM pg_catalog.pg_rewrite rule JOIN pg_catalog.pg_class relation ON relation.oid = rule.ev_class
      JOIN target_schema ON relation.relnamespace = target_schema.oid), '[]'::jsonb) AS rules,
    coalesce((SELECT jsonb_agg(attribute.attname ORDER BY attribute.attname)
      FROM pg_catalog.pg_attrdef definition JOIN pg_catalog.pg_attribute attribute
        ON attribute.attrelid = definition.adrelid AND attribute.attnum = definition.adnum
      JOIN pg_catalog.pg_class relation ON relation.oid = definition.adrelid
      JOIN target_schema ON relation.relnamespace = target_schema.oid), '[]'::jsonb) AS defaults,
    (SELECT count(*)::integer FROM pg_catalog.pg_default_acl default_acl CROSS JOIN target_schema
      WHERE default_acl.defaclnamespace = target_schema.oid) AS default_acl_count,
    (SELECT count(*)::integer FROM pg_catalog.pg_depend dependency CROSS JOIN target_schema
      WHERE dependency.refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
        AND dependency.refobjid = target_schema.oid
        AND dependency.classid NOT IN ('pg_catalog.pg_class'::pg_catalog.regclass,
          'pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_type'::pg_catalog.regclass)) AS unknown_dependency_count,
    coalesce(pg_catalog.has_function_privilege('worksphere_app'::name, pg_catalog.to_regprocedure('worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)'), 'EXECUTE'), false) AS consume_app,
    coalesce(pg_catalog.has_function_privilege('worksphere_authn'::name, pg_catalog.to_regprocedure('worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)'), 'EXECUTE'), false) AS consume_authn,
    coalesce(pg_catalog.has_function_privilege('worksphere_worker'::name, pg_catalog.to_regprocedure('worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)'), 'EXECUTE'), false) AS consume_worker,
    coalesce(pg_catalog.has_function_privilege('worksphere_worker'::name, pg_catalog.to_regprocedure('worksphere_rate_limit.prune_expired_rate_limits(integer)'), 'EXECUTE'), false) AS prune_worker,
    coalesce(pg_catalog.has_function_privilege('worksphere_app'::name, pg_catalog.to_regprocedure('worksphere_rate_limit.prune_expired_rate_limits(integer)'), 'EXECUTE'), false) AS prune_app,
    coalesce(pg_catalog.has_function_privilege('worksphere_authn'::name, pg_catalog.to_regprocedure('worksphere_rate_limit.prune_expired_rate_limits(integer)'), 'EXECUTE'), false) AS prune_authn,
    EXISTS (SELECT 1 FROM pg_catalog.pg_proc function_record CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(function_record.proacl, pg_catalog.acldefault('f', function_record.proowner))) acl CROSS JOIN roles
      WHERE function_record.pronamespace = (SELECT oid FROM target_schema)
        AND (acl.grantee = 0 OR acl.privilege_type <> 'EXECUTE' OR
          acl.grantee NOT IN (roles.owner_oid, roles.app_oid, roles.authn_oid, roles.worker_oid) OR
          (acl.grantee <> roles.owner_oid AND acl.is_grantable))) AS unexpected_function_acl,
    EXISTS (SELECT 1 FROM pg_catalog.pg_type type_record CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(type_record.typacl, pg_catalog.acldefault('T', type_record.typowner))) acl CROSS JOIN roles
      WHERE type_record.typnamespace = (SELECT oid FROM target_schema)
        AND (acl.grantee <> roles.owner_oid OR acl.privilege_type <> 'USAGE' OR acl.is_grantable)) AS unexpected_type_acl,
    EXISTS (SELECT 1 FROM pg_catalog.pg_class relation CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) acl CROSS JOIN target_schema CROSS JOIN roles
      WHERE relation.relnamespace = target_schema.oid AND
        (acl.grantee <> roles.owner_oid OR acl.privilege_type <> 'SELECT' AND acl.privilege_type <> 'INSERT' AND
         acl.privilege_type <> 'UPDATE' AND acl.privilege_type <> 'DELETE' AND acl.privilege_type <> 'TRUNCATE' OR acl.is_grantable)) AS unexpected_table_acl,
    EXISTS (SELECT 1 FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = relation.oid
      CROSS JOIN target_schema
      WHERE relation.relnamespace = target_schema.oid AND attribute.attnum > 0 AND
        NOT attribute.attisdropped AND attribute.attacl IS NOT NULL) AS unexpected_column_acl
`;

async function inspectRateLimitMigrationInventory(client) {
  const result = await client.query(RATE_LIMIT_RECOVERY_INVENTORY_SQL, ["worksphere_rate_limit", RATE_LIMIT_OWNER_ROLE]);
  const row = result.rows?.length === 1 ? result.rows[0] : null;
  if (!row || row.schema_exists !== true) return { state: "incomplete", row: null };
  // Keep the snapshot for diagnosis, but do not treat its partial catalog coverage
  // as proof that retry or cleanup is safe.
  return { state: classifyRateLimitMigrationInventory(row), row };
}

async function reconcileRateLimitMigration(pool, { expectedIdentity, identityVerifier, migration, rollbackConfirmed }) {
  const client = await pool.connect();
  let lockAcquired = false;
  let releaseError;
  try {
    await identityVerifier(client, expectedIdentity);
    await verifyMigrationRole(client);
    await verifyRateLimitOwnerRole(client);
    await verifyMigrationRoleMemberships(client);
    const currentIdentity = await client.query("SELECT current_user AS role_name, session_user AS session_role");
    if (currentIdentity.rows?.[0]?.role_name !== REQUIRED_MIGRATION_ROLE ||
        currentIdentity.rows?.[0]?.session_role !== REQUIRED_MIGRATION_ROLE) {
      throw new Error("Recovery connection is not using the verified migration role.");
    }
    await client.query("SELECT pg_advisory_lock($1, $2)", MIGRATION_LOCK_KEYS);
    lockAcquired = true;

    const ledgerResult = await client.query(`
      SELECT version, name, checksum FROM ${HISTORY_TABLE} WHERE version = $1
    `, [RATE_LIMIT_OWNER_MIGRATION.version]);
    const inventoryResult = await inspectRateLimitMigrationInventory(client);
    const schemaRow = inventoryResult.row;
    const hasArtifacts = inventoryResult.state !== "empty";
    const state = classifyRateLimitMigrationRecovery({
      identityVerified: true,
      schemaValid: schemaRow?.owner_matches === true,
      ledgerRows: ledgerResult.rows,
      hasArtifacts,
      migratorCanCreate: schemaRow?.migrator_create === true,
      expectedChecksum: migration.checksum,
      rollbackConfirmed: rollbackConfirmed === true,
      schemaInventoryState: inventoryResult.state
    });
    return state;
  } catch (error) {
    releaseError = new Error("Rate-limit migration recovery inspection was incomplete; discard the database connection.");
    throw error;
  } finally {
    if (lockAcquired) {
      try {
        const unlocked = await client.query("SELECT pg_advisory_unlock($1, $2)", MIGRATION_LOCK_KEYS);
        if (unlocked.rows?.[0]?.pg_advisory_unlock === false) {
          releaseError = new Error("Rate-limit migration recovery lock was not released.");
        }
      } catch {
        releaseError = new Error("Rate-limit migration recovery lock release failed.");
      }
    }
    client.release(releaseError);
  }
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

async function runMigrationsOnPool({
  pool, migrationsDirectory, logger = console, expectedIdentity, identityVerifier = verifyDatabaseIdentity,
  onMigrationArtifact
}) {
  const migrations = await loadMigrations(migrationsDirectory);
  const client = await pool.connect();
  let lockAcquired = false;
  let releaseError;
  let rateLimitRecovery;
  let rateLimitMigrationError;
  let rateLimitRollbackConfirmed = false;
  let migrationResult;

  try {
    try {
      await identityVerifier(client, expectedIdentity);
      await verifyMigrationRole(client);
    } catch {
      releaseError = new Error("Migration destination identity could not be verified; discard the database connection.");
      throw new Error("Could not verify the provisioned PostgreSQL destination and migration role.");
    }

    try {
      await client.query("SELECT pg_advisory_lock($1, $2)", MIGRATION_LOCK_KEYS);
      lockAcquired = true;
    } catch (error) {
      releaseError = new Error("Could not confirm migration lock state; discard the database connection.");
      throw error;
    }

    const historyPresence = await client.query(
      "SELECT pg_catalog.to_regclass($1) IS NOT NULL AS found",
      [HISTORY_TABLE]
    );
    const preliminaryHistory = historyPresence.rows?.[0]?.found === true
      ? await client.query(`SELECT version FROM ${HISTORY_TABLE}`)
      : { rows: [] };
    const preliminaryVersions = new Set(preliminaryHistory.rows.map((row) => row.version.trim()));
    if (migrations.some((migration) => migration.version < RATE_LIMIT_OWNER_MIGRATION.version &&
        !preliminaryVersions.has(migration.version))) {
      try {
        await verifyNoLegacyMigrationRoleMemberships(client);
      } catch {
        releaseError = new Error("Legacy migration role membership state could not be verified; discard the database connection.");
        throw new Error("Migrations through 0015 require the existing isolated worksphere_migrator role.");
      }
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

      const rateLimitOwnerMigration = migration.version === RATE_LIMIT_OWNER_MIGRATION.version;
      if (rateLimitOwnerMigration && migration.name !== RATE_LIMIT_OWNER_MIGRATION.name) {
        throw new Error("Migration 0016 must use the approved rate-limit storage migration filename.");
      }
      if (rateLimitOwnerMigration) {
        try {
          await verifyRateLimitOwnerPrerequisites(client);
        } catch (error) {
          releaseError = new Error("Rate-limit owner/schema prerequisites could not be verified; discard the database connection.");
          if (/unexpected role memberships/.test(error?.message ?? "")) throw error;
          throw new Error("Could not verify the provisioned rate-limit owner role, membership, and schema.");
        }
      }
      if (await hasMigrationArtifacts(client, migration)) {
        throw new Error(
          `Artifacts for ${migration.name} already exist without a history record. Refusing to run it again.`
        );
      }
      const migrationSql = unwrapMigrationTransaction(migration.sql, {
        allowRateLimitOwnerRevoke: migration.version === "0016"
      });

      try {
        await runClientTransaction(client, async () => {
          await client.query(migrationSql);
          const migrationIdentity = await client.query(
            "SELECT current_user AS role_name, session_user AS session_role"
          );
          const role = migrationIdentity.rows?.[0];
          if (role?.role_name !== REQUIRED_MIGRATION_ROLE || role?.session_role !== REQUIRED_MIGRATION_ROLE) {
            throw new Error("Migration role identity changed before history insertion.");
          }
          await client.query(
            `INSERT INTO ${HISTORY_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`,
            [migration.version, migration.name, migration.checksum]
          );
        }, () => {
          releaseError = new Error("Migration transaction state is uncertain; discard the database connection.");
        });
      } catch (error) {
        if (rateLimitOwnerMigration) rateLimitRollbackConfirmed = !releaseError;
        notifyMigrationArtifact(onMigrationArtifact, {
          type: "migration-uncertain", version: migration.version, name: migration.name
        });
        if (rateLimitOwnerMigration) {
          rateLimitMigrationError = error;
          rateLimitRecovery = migration;
          break;
        }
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

    migrationResult = { applied: appliedNow, skipped };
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

  if (rateLimitRecovery) {
    let recoveryState;
    try {
      recoveryState = await reconcileRateLimitMigration(pool, {
        expectedIdentity, identityVerifier, migration: rateLimitRecovery,
        rollbackConfirmed: rateLimitRollbackConfirmed
      });
    } catch {
      throw new Error("Migration 0016 failed and its destination, ledger, or object state could not be reconciled; stop for operator review.", {
        cause: rateLimitMigrationError
      });
    }
    if (recoveryState === "operator-review") {
      throw new Error("Migration 0016 recovery requires operator review; no retry or cleanup was performed.", {
        cause: rateLimitMigrationError
      });
    }
    throw rateLimitMigrationError;
  }
  return migrationResult;
}

/**
 * Resolve a PostgreSQL connection config for remote migration mode.
 * - Rejects loopback hosts, malformed URLs, missing hosts.
 * - Builds programmatic TLS options with rejectUnauthorized: true.
 * - If caPath is supplied, reads the PEM file and uses it as ssl.ca.
 * - If caPath is omitted, relies on the OS trust store while still verifying the hostname.
 * - The URL sslmode parameter cannot override the programmatic ssl configuration.
 *
 * @param {string} connectionString - A postgres:// or postgresql:// URL.
 * @param {object} [options] - Optional options.
 * @param {string} [options.caPath] - Path to a PEM file containing the root CA (optional).
 * @returns {object} A frozen pg Pool configuration object.
 * @throws {Error} If the host is loopback, the URL is malformed, the host is missing,
 *                 or the CA file cannot be read.
 */
export async function resolveRemoteDatabaseConfig(connectionString, { caPath, expectedHostname } = {}) {
  // 1️⃣ Parse the URL
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("MIGRATION_DATABASE_URL must be a valid PostgreSQL URL.");
  }

  // 2️⃣ Validate protocol
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("MIGRATION_DATABASE_URL must use the PostgreSQL protocol.");
  }

  // 3️⃣ Extract and normalise the hostname
  const hostname = normalizedHost(parsed.hostname);
  if (!hostname) {
    throw new Error("MIGRATION_DATABASE_URL must specify a hostname.");
  }

  // Neon pooler endpoints cannot hold the session advisory lock, regardless of the configured pin.
  if (isNeonPooledHostname(hostname)) {
    throw new Error("Remote migrations require a direct Neon endpoint; pooled Neon endpoints are not supported.");
  }

  // The expected endpoint is independently configured, never inferred from the URL.
  const pinnedHostname = resolveExpectedRemoteHostname(expectedHostname);
  if (hostname !== pinnedHostname) {
    throw new Error("MIGRATION_DATABASE_URL hostname does not match the expected remote PostgreSQL hostname.");
  }

  // 4️⃣ Reject loopback addresses – remote mode must not be used for 127.0.0.1 or ::1
  if (isLoopbackAddress(hostname)) {
    throw new Error(
      "Remote migration mode does not support loopback hosts; use the legacy loop‑back path."
    );
  }

  // 5️⃣ Build programmatic TLS options – always rejectUnauthorized: true
  const sslOpts = { rejectUnauthorized: true, servername: pinnedHostname };

  // 6️⃣ If a CA path is supplied, read it; fail clearly if unreadable or invalid
  if (caPath) {
    try {
      sslOpts.ca = await readFile(caPath, "utf8");
    } catch (err) {
      throw new Error(
        `MIGRATION_CA_CERT_PATH points to an unreadable or invalid CA file: ${err.message}`
      );
    }
  }
  // If caPath is omitted, sslOpts.ca stays undefined, and pg will use the OS trust store.

  // 7️⃣ Parse the connection string with pg‑connection‑string, then overlay our sslOpts
  //    (this ensures URL sslmode cannot silently disable verification)
  let pgConfig;
  try {
    pgConfig = parsePgConnectionString(connectionString);
  } catch (err) {
    throw new Error(`MIGRATION_DATABASE_URL could not be parsed by pg‑connection-string: ${err.message}`);
  }
  // Programmatic ssl options take precedence over any sslmode in the URL
  pgConfig.ssl = sslOpts;
  // Preserve the exact hostname for TCP routing and TLS certificate identity checks.
  pgConfig.host = pinnedHostname;

  // 8️⃣ Return a frozen configuration object
  return Object.freeze(pgConfig);
}

export async function runMigrations(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("runMigrations expects a configuration object.");
  }
  if (["pool", "createPool", "connectionConfig", "expectedDatabase", "expectedRole"].some((key) => Object.hasOwn(options, key))) {
    throw new Error("runMigrations accepts a connectionString only; pool, connection, and expected-target injection are not supported.");
  }
  const { connectionString, migrationsDirectory, logger = console, onMigrationArtifact, remote } = options;
  if (onMigrationArtifact !== undefined && typeof onMigrationArtifact !== "function") {
    throw new Error("onMigrationArtifact must be a synchronous observer function.");
  }
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    throw new Error("A validated migration database URL is required.");
  }
  const isRemote = remote === true;
  const expectedDatabaseVariable = isRemote ? "WORKSPHERE_EXPECTED_REMOTE_DATABASE" : "WORKSPHERE_EXPECTED_DATABASE";
  const expectedRoleVariable = isRemote ? "WORKSPHERE_EXPECTED_REMOTE_MIGRATION_ROLE" : "WORKSPHERE_EXPECTED_MIGRATION_ROLE";
  const expectedDatabase = process.env[expectedDatabaseVariable];
  const expectedRole = process.env[expectedRoleVariable];
  if (typeof expectedDatabase !== "string" || !expectedDatabase || expectedDatabase.trim() !== expectedDatabase) {
    throw new Error(`Set ${expectedDatabaseVariable} to the exact expected ${isRemote ? "remote" : "local"} database name.`);
  }
  if (typeof expectedRole !== "string" || !expectedRole || expectedRole.trim() !== expectedRole) {
    throw new Error(`Set ${expectedRoleVariable} to the exact expected migration role.`);
  }
  if (expectedRole !== REQUIRED_MIGRATION_ROLE) {
    throw new Error(`${expectedRoleVariable} must be exactly worksphere_migrator.`);
  }
  const expectedIdentity = isRemote
    ? resolveExpectedRemoteDatabaseIdentityFromEnvironment({ databaseName: expectedDatabase, roleName: expectedRole })
    : resolveExpectedDatabaseIdentityFromEnvironment({ databaseName: expectedDatabase, roleName: expectedRole });
  let connectionConfig;
  if (isRemote) {
    connectionConfig = await resolveRemoteDatabaseConfig(connectionString, {
      caPath: options.caPath,
      expectedHostname: expectedIdentity.serverHostname
    });
  } else {
    connectionConfig = await resolveLoopbackDatabaseConfig(connectionString);
  }
  const pool = new Pool(connectionConfig);
  try {
    return await runMigrationsOnPool({
      pool, migrationsDirectory, logger, expectedIdentity,
      identityVerifier: isRemote ? verifyRemoteDatabaseIdentity : verifyDatabaseIdentity,
      onMigrationArtifact
    });
  } finally {
    await pool.end();
  }
}
