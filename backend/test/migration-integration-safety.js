import {
  resolveLoopbackDatabaseConfig
} from "../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentityFromEnvironment } from "../src/db/destination-identity.js";

const FORBIDDEN_DATABASE = "worksphere_local_test";
const REQUIRED_ROLE = "worksphere_migrator";
const FIXTURE_VERSION = "9001";
const FIXTURE_NAME = "9001_phase1_probe.sql";

export async function resolveMigrationIntegrationTarget(connectionString, {
  source = process.env,
  resolveConfig = resolveLoopbackDatabaseConfig
} = {}) {
  const expectedDatabase = source.WORKSPHERE_EXPECTED_DATABASE;
  if (typeof expectedDatabase !== "string" || !expectedDatabase || expectedDatabase.trim() !== expectedDatabase) {
    throw new Error("WORKSPHERE_EXPECTED_DATABASE is required for migration integration tests.");
  }
  if (expectedDatabase.toLowerCase() === FORBIDDEN_DATABASE) {
    throw new Error("The worksphere_local_test database is reserved for application integration tests.");
  }
  if (source.WORKSPHERE_EXPECTED_MIGRATION_ROLE !== REQUIRED_ROLE) {
    throw new Error("WORKSPHERE_EXPECTED_MIGRATION_ROLE must be exactly worksphere_migrator.");
  }

  const connectionConfig = await resolveConfig(connectionString);
  if (connectionConfig.database !== expectedDatabase) {
    throw new Error("The migration test URL database does not match WORKSPHERE_EXPECTED_DATABASE.");
  }
  const expectedIdentity = resolveExpectedDatabaseIdentityFromEnvironment({
    databaseName: expectedDatabase,
    roleName: REQUIRED_ROLE,
    source
  });
  return Object.freeze({ connectionConfig, expectedIdentity });
}

export function createMigrationArtifactOwnership() {
  const ownership = {
    historySchemaCreated: false,
    historyTableCreated: false,
    historySchemaOid: null,
    historyTableOid: null,
    migrationRecordCreated: false,
    probeTableCreated: false,
    probeTableOid: null,
    historyCreationUncertain: false,
    migrationOutcomeUncertain: false,
    observe(event) {
      if (event?.type === "history-created") {
        ownership.historySchemaCreated ||= event.schemaCreated === true;
        ownership.historyTableCreated ||= event.tableCreated === true;
        ownership.historySchemaOid = event.schemaOid ?? ownership.historySchemaOid;
        ownership.historyTableOid = event.tableOid ?? ownership.historyTableOid;
      } else if (event?.type === "history-creation-uncertain") {
        ownership.historyCreationUncertain = true;
      } else if (event?.type === "migration-applied" && event.version === FIXTURE_VERSION && event.name === FIXTURE_NAME) {
        ownership.migrationRecordCreated = true;
        ownership.probeTableCreated = true;
      } else if (event?.type === "migration-uncertain" && event.version === FIXTURE_VERSION) {
        ownership.migrationOutcomeUncertain = true;
      } else if (event?.type === "probe-object-identified" && ownership.probeTableCreated) {
        ownership.probeTableOid = event.objectOid;
      }
    }
  };
  return ownership;
}

export async function cleanupMigrationArtifacts(client, ownership, fixture) {
  const failures = [];
  const attempt = async (label, operation) => {
    try { await operation(); }
    catch { failures.push(new Error(`Migration integration cleanup failed while ${label}.`)); }
  };

  if (ownership.historyCreationUncertain) {
    failures.push(new Error("Migration history creation outcome is uncertain; refusing to remove unverified objects."));
  }
  if (ownership.migrationOutcomeUncertain) {
    failures.push(new Error("Fixture migration outcome is ambiguous; refusing to remove unverified migration artifacts."));
  }

  if (ownership.migrationRecordCreated) {
    await attempt("removing the test-owned migration history record", async () => {
      const result = await client.query(`
        DELETE FROM worksphere_meta.schema_migrations
        WHERE version = $1 AND name = $2 AND checksum = $3
      `, [fixture.version, fixture.name, fixture.checksum]);
      if (result.rowCount !== 1) throw new Error("owned migration history record was not uniquely removed");
    });
  }

  if (ownership.probeTableCreated && !ownership.migrationOutcomeUncertain) {
    await attempt("dropping the test-owned probe table", async () => {
      const result = await client.query(`
        SELECT pg_catalog.to_regclass('public.phase1_migration_probe') IS NOT NULL AS exists,
               EXISTS (
                 SELECT 1 FROM pg_catalog.pg_class AS relation
                 JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
                 WHERE namespace.nspname = 'public' AND relation.relname = 'phase1_migration_probe'
                   AND relation.relkind = 'r'
                   AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
                   AND relation.oid::text = $1
               ) AS owned
      `, [ownership.probeTableOid]);
      const state = result.rows?.[0];
      if (!state?.exists) return;
      if (state.owned !== true) throw new Error("probe table ownership changed");
      await client.query("DROP TABLE public.phase1_migration_probe");
    });
  }

  if (ownership.historyTableCreated && !ownership.historyCreationUncertain) {
    await attempt("dropping the empty test-owned migration history table", async () => {
      const stateResult = await client.query(`
        SELECT EXISTS (
                 SELECT 1 FROM pg_catalog.pg_class AS relation
                 JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
                 WHERE namespace.nspname = 'worksphere_meta' AND relation.relname = 'schema_migrations'
                   AND relation.relkind = 'r'
                   AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
                   AND relation.oid::text = $1
               ) AS owned
      `, [ownership.historyTableOid]);
      if (stateResult.rows?.[0]?.owned !== true) throw new Error("history table ownership changed");
      const countResult = await client.query("SELECT count(*)::integer AS row_count FROM worksphere_meta.schema_migrations");
      if (countResult.rows?.[0]?.row_count !== 0) throw new Error("history table is not empty");
      await client.query("DROP TABLE worksphere_meta.schema_migrations");
    });
  }

  if (ownership.historySchemaCreated && !ownership.historyCreationUncertain) {
    await attempt("dropping the test-owned empty migration history schema", async () => {
      const stateResult = await client.query(`
        SELECT EXISTS (
          SELECT 1 FROM pg_catalog.pg_namespace AS namespace
          WHERE namespace.nspname = 'worksphere_meta'
            AND namespace.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
            AND namespace.oid::text = $1
        ) AS owned,
        NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class AS object
          JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.relnamespace
          WHERE namespace.nspname = 'worksphere_meta'
        ) AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_proc AS object
          JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.pronamespace
          WHERE namespace.nspname = 'worksphere_meta'
        ) AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_type AS object
          JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = object.typnamespace
          WHERE namespace.nspname = 'worksphere_meta' AND object.typrelid = 0
        ) AS empty
      `, [ownership.historySchemaOid]);
      if (stateResult.rows?.[0]?.owned !== true) throw new Error("history schema ownership changed");
      if (stateResult.rows?.[0]?.empty !== true) throw new Error("history schema contains an unexpected object");
      // No CASCADE: PostgreSQL refuses to remove a schema containing any unexpected object.
      await client.query("DROP SCHEMA worksphere_meta");
    });
  }

  return failures;
}
