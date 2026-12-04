import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import {
  checksumMigration, runMigrations, verifyMigrationConnection
} from "../../src/db/migration-runner.js";
import {
  cleanupMigrationArtifacts, createMigrationArtifactOwnership,
  resolveMigrationIntegrationTarget
} from "../migration-integration-safety.js";

const testUrl = process.env.WORKSPHERE_MIGRATION_TEST_URL;
const postgresTest = testUrl ? test : test.skip;

postgresTest("fresh disposable local PostgreSQL database tracks a fixture migration once", async () => {
  let pool;
  let migrationsDirectory;
  let expectedIdentity;
  let targetVerified = false;
  let primaryFailure;
  const ownership = createMigrationArtifactOwnership();
  const fixture = {
    version: "9001",
    name: "9001_phase1_probe.sql",
    sql: `
      -- Test-only migration fixture. Does not apply WorkSphere migrations.
      BEGIN;
      CREATE TABLE phase1_migration_probe (id INTEGER PRIMARY KEY);
      COMMIT;
    `
  };
  fixture.checksum = checksumMigration(fixture.sql);

  try {
    const target = await resolveMigrationIntegrationTarget(testUrl);
    expectedIdentity = target.expectedIdentity;
    const { Pool } = pg;
    pool = new Pool({ ...target.connectionConfig, max: 2 });
    migrationsDirectory = await mkdtemp(path.join(os.tmpdir(), "worksphere-migrations-"));

    // Verify the first connection before even the read-only catalog preflight.
    const preflightClient = await pool.connect();
    let discardPreflightClient;
    try {
      await verifyMigrationConnection(preflightClient, expectedIdentity);
      const before = await preflightClient.query(`
        SELECT
          pg_catalog.to_regnamespace('worksphere_meta') IS NOT NULL AS has_history_schema,
          pg_catalog.to_regclass('worksphere_meta.schema_migrations') IS NOT NULL AS has_history,
          pg_catalog.to_regclass('public.organizations') IS NOT NULL AS has_organizations,
          pg_catalog.to_regclass('public.users') IS NOT NULL AS has_users,
          pg_catalog.to_regclass('public.organization_memberships') IS NOT NULL AS has_memberships,
          pg_catalog.to_regclass('public.user_sessions') IS NOT NULL AS has_sessions,
          pg_catalog.to_regclass('public.phase1_migration_probe') IS NOT NULL AS has_probe,
          EXISTS (
            SELECT 1 FROM pg_catalog.pg_class AS relation
            JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
            WHERE namespace.nspname = 'public'
              AND relation.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
              AND relation.relname NOT LIKE 'pg_%'
          ) AS has_other_public_relations
      `);
      assert.equal(
        Object.values(before.rows[0]).some(Boolean),
        false,
        "Use a fresh, disposable migration-test database that is not worksphere_local_test."
      );
      targetVerified = true;
    } catch (error) {
      discardPreflightClient = error;
      throw error;
    } finally {
      preflightClient.release(discardPreflightClient);
    }

    await writeFile(path.join(migrationsDirectory, fixture.name), fixture.sql);
    const logger = { info() {} };
    const options = {
      connectionString: testUrl,
      migrationsDirectory,
      logger,
      onMigrationArtifact: (event) => ownership.observe(event)
    };
    // Await both runs even if one fails so cleanup never races a second runner.
    const attempts = await Promise.allSettled([runMigrations(options), runMigrations(options)]);
    const firstFailure = attempts.find((attempt) => attempt.status === "rejected");
    if (firstFailure) throw firstFailure.reason;
    const [first, second] = attempts.map((attempt) => attempt.value);
    assert.equal(first.applied.length + second.applied.length, 1);
    assert.equal(first.skipped.length + second.skipped.length, 1);

    const rerun = await runMigrations(options);
    assert.deepEqual(rerun.applied, []);
    assert.equal(rerun.skipped.length, 1);
    const probe = await queryVerified(pool, expectedIdentity, `
      SELECT relation.oid::text AS object_oid,
             relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user) AS owned
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'public' AND relation.relname = 'phase1_migration_probe'
        AND relation.relkind = 'r'
    `);
    assert.equal(probe.rowCount, 1);
    assert.equal(probe.rows[0].owned, true);
    ownership.observe({ type: "probe-object-identified", objectOid: probe.rows[0].object_oid });
  } catch (error) {
    primaryFailure = error;
  }

  const cleanupFailures = [];
  if (pool && targetVerified) {
    let cleanupClient;
    let discardCleanupClient;
    try {
      cleanupClient = await pool.connect();
      await verifyMigrationConnection(cleanupClient, expectedIdentity);
      cleanupFailures.push(...await cleanupMigrationArtifacts(cleanupClient, ownership, fixture));
    } catch {
      discardCleanupClient = new Error("Cleanup connection could not be verified; no database cleanup was attempted.");
      cleanupFailures.push(discardCleanupClient);
    } finally {
      cleanupClient?.release(discardCleanupClient);
    }
  }

  if (pool) {
    try { await pool.end(); }
    catch { cleanupFailures.push(new Error("Could not close the migration integration test pool.")); }
  }
  if (migrationsDirectory) {
    try { await rm(migrationsDirectory, { recursive: true, force: true }); }
    catch { cleanupFailures.push(new Error("Could not remove the temporary migration fixture directory.")); }
  }

  if (primaryFailure && cleanupFailures.length) {
    throw new AggregateError([primaryFailure, ...cleanupFailures],
      "Migration integration test failed and one or more cleanup operations also failed.");
  }
  if (primaryFailure) throw primaryFailure;
  if (cleanupFailures.length) {
    throw new AggregateError(cleanupFailures, "One or more migration integration cleanup operations failed.");
  }
});

async function queryVerified(pool, expectedIdentity, sql, params = []) {
  const client = await pool.connect();
  let releaseError;
  try {
    await verifyMigrationConnection(client, expectedIdentity);
    return await client.query(sql, params);
  } catch (error) {
    releaseError = error;
    throw error;
  } finally {
    client.release(releaseError);
  }
}
