import { resolveLoopbackDatabaseConfig } from "../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity, verifyDatabaseIdentity } from "../src/db/destination-identity.js";

const FORBIDDEN_DATABASE = "worksphere_local_test";
export const APPROVED_A02_HTTP_DATABASE_PATTERN = /^worksphere_a02_http_test_[0-9a-f]{32}$/;

const FIXTURE_COLLECTIONS = Object.freeze([
  "organizations", "users", "memberships", "sessions", "invitations",
  "teams", "teamMemberships", "projects", "milestones", "tasks", "comments"
]);

export function isA02HttpIntegrationEnabled(source = process.env) {
  return source?.WORKSPHERE_RUN_A02_HTTP_INTEGRATION === "1";
}

function parseStrictPort(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error("WORKSPHERE_A02_HTTP_TEST_SERVER_PORT must be a base-10 integer string.");
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("WORKSPHERE_A02_HTTP_TEST_SERVER_PORT must be between 1 and 65535.");
  }
  return port;
}

function resolveConfiguredPort(portValue) {
  if (portValue === undefined || portValue === null) return 5432;
  const text = typeof portValue === "number" ? String(portValue) : portValue;
  if (typeof text !== "string" || !/^\d+$/.test(text)) {
    throw new Error("A02 HTTP integration database URL port must be a valid base-10 integer.");
  }
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error("A02 HTTP integration database URL port must be between 1 and 65535.");
  }
  return parsed;
}

export async function resolveA02HttpIntegrationTargets({
  appUrl,
  migratorUrl,
  source = process.env,
  resolveConfig = resolveLoopbackDatabaseConfig
} = {}) {
  if (!isA02HttpIntegrationEnabled(source)) {
    throw new Error("A02 HTTP integration tests require WORKSPHERE_RUN_A02_HTTP_INTEGRATION=1.");
  }

  const databaseName = source?.WORKSPHERE_A02_HTTP_TEST_EXPECTED_DATABASE;
  if (typeof databaseName !== "string" || databaseName.length === 0 || databaseName.trim() !== databaseName ||
      databaseName.toLowerCase() === FORBIDDEN_DATABASE ||
      !APPROVED_A02_HTTP_DATABASE_PATTERN.test(databaseName)) {
    throw new Error("A02 HTTP integration tests require a uniquely named worksphere_a02_http_test_<32-hex> database.");
  }

  const serverAddress = source?.WORKSPHERE_A02_HTTP_TEST_SERVER_ADDRESS;
  const serverPort = parseStrictPort(source?.WORKSPHERE_A02_HTTP_TEST_SERVER_PORT);
  const localInstanceId = source?.WORKSPHERE_A02_HTTP_TEST_INSTANCE_ID;

  const appIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_app", serverAddress, serverPort, localInstanceId
  });
  const migratorIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_migrator", serverAddress, serverPort, localInstanceId
  });

  if (typeof appUrl !== "string" || !appUrl || typeof migratorUrl !== "string" || !migratorUrl) {
    throw new Error("Explicit A02 HTTP integration app and migrator connection URLs are required.");
  }

  const [appConfig, migratorConfig] = await Promise.all([
    resolveConfig(appUrl),
    resolveConfig(migratorUrl)
  ]);

  if (appConfig.host !== appIdentity.serverAddress || migratorConfig.host !== migratorIdentity.serverAddress) {
    throw new Error("A02 HTTP integration URLs must match WORKSPHERE_A02_HTTP_TEST_SERVER_ADDRESS.");
  }
  if (resolveConfiguredPort(appConfig.port) !== appIdentity.serverPort ||
      resolveConfiguredPort(migratorConfig.port) !== migratorIdentity.serverPort) {
    throw new Error("A02 HTTP integration URLs must match WORKSPHERE_A02_HTTP_TEST_SERVER_PORT.");
  }
  if (appConfig.database !== databaseName || migratorConfig.database !== databaseName) {
    throw new Error("Both A02 HTTP integration URLs must target the exact expected disposable database.");
  }
  if (appConfig.user !== "worksphere_app" || migratorConfig.user !== "worksphere_migrator") {
    throw new Error("A02 HTTP integration URLs must use worksphere_app and worksphere_migrator.");
  }

  return Object.freeze({
    appConfig,
    migratorConfig,
    appIdentity,
    migratorIdentity,
    databaseName
  });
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
    async query(sql, params) {
      const client = await connect();
      try {
        return await client.query(sql, params);
      } finally {
        client.release();
      }
    },
    end: () => pool.end()
  };
}

export function createA02HttpFixtureLedger() {
  return Object.fromEntries(FIXTURE_COLLECTIONS.map((collection) => [collection, []]));
}

export function rememberA02HttpFixture(ledger, collection, row) {
  if (!FIXTURE_COLLECTIONS.includes(collection) || !Array.isArray(ledger?.[collection]) ||
      !row || typeof row !== "object") {
    throw new TypeError("Invalid A02 HTTP integration fixture ledger entry.");
  }
  const key = row.id ?? `${row.organizationId}:${row.teamId ?? ""}:${row.userId ?? ""}`;
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("An A02 HTTP integration fixture must have a stable identity.");
  }
  if (!ledger[collection].some((entry) => (entry.id ?? `${entry.organizationId}:${entry.teamId ?? ""}:${entry.userId ?? ""}`) === key)) {
    ledger[collection].push(Object.freeze({ ...row }));
  }
  return row;
}

export function buildA02HttpCleanupOperations(ledger) {
  const organizationIds = ledger.organizations.map((row) => row.id);
  const operations = [];

  if (organizationIds.length > 0) {
    for (const [label, table] of [
      ["notification outbox", "public.notification_outbox"],
      ["task activity", "public.task_activity"],
      ["task comments", "public.task_comments"],
      ["tasks", "public.tasks"],
      ["milestones", "public.project_milestones"],
      ["projects", "public.projects"],
      ["team memberships", "public.team_memberships"],
      ["teams", "public.teams"],
      ["organization invitations", "public.organization_invitations"],
      ["organization memberships", "public.organization_memberships"]
    ]) {
      operations.push({
        label,
        sql: `DELETE FROM ${table} WHERE organization_id = ANY($1::uuid[])`,
        params: [organizationIds]
      });
    }
  }

  if (ledger.sessions.length > 0) {
    operations.push({
      label: "user sessions",
      sql: `DELETE FROM public.user_sessions AS session
        USING unnest($1::uuid[], $2::uuid[]) AS owned(id, user_id)
        WHERE session.id = owned.id AND session.user_id = owned.user_id`,
      params: [ledger.sessions.map((row) => row.id), ledger.sessions.map((row) => row.userId)]
    });
  }

  if (ledger.users.length > 0) {
    operations.push({
      label: "test users",
      sql: `DELETE FROM public.users AS user_record
        USING unnest($1::uuid[], $2::text[]) AS owned(id, email)
        WHERE user_record.id = owned.id AND user_record.email = owned.email`,
      params: [ledger.users.map((row) => row.id), ledger.users.map((row) => row.email)]
    });
  }

  if (ledger.organizations.length > 0) {
    operations.push({
      label: "test organizations",
      sql: `DELETE FROM public.organizations AS organization
        USING unnest($1::uuid[], $2::text[]) AS owned(id, slug)
        WHERE organization.id = owned.id AND organization.slug = owned.slug`,
      params: [ledger.organizations.map((row) => row.id), ledger.organizations.map((row) => row.slug)]
    });
  }

  return operations;
}
