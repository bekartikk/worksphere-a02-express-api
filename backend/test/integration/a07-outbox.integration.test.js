import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  checksumMigration, resolveLoopbackDatabaseConfig
} from "../../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity, verifyDatabaseIdentity } from "../../src/db/destination-identity.js";
import { createProject } from "../../src/projects/service.js";
import { createTask } from "../../src/tasks/service.js";
import { PostgresOutboxStore } from "../../../workers/src/postgres-outbox-store.js";
import {
  buildTaskFixtureCleanupOperations, createTaskFixtureLedger, rememberTaskFixture
} from "../task-management-fixture-cleanup.js";

const enabled = process.env.WORKSPHERE_RUN_A07_OUTBOX_INTEGRATION === "1";
const postgresTest = enabled ? test : (name, callback) => test(name, {
  skip: "set WORKSPHERE_RUN_A07_OUTBOX_INTEGRATION=1 only for a verified empty disposable A07 database"
}, callback);

const DATABASE_PATTERN = /^worksphere_a07_test_[0-9a-f]{32}$/;

postgresTest("migration 0010 enforces outbox claim and retry boundaries", async (t) => {
  const databaseName = process.env.WORKSPHERE_A07_TEST_EXPECTED_DATABASE;
  assert.match(databaseName ?? "", DATABASE_PATTERN,
    "A07 integration requires a uniquely named worksphere_a07_test_<32-hex> database.");
  assert.equal(process.env.WORKSPHERE_A07_TEST_CONFIRM_DISPOSABLE_DATABASE, databaseName,
    "Set the explicit disposable-database confirmation to the exact expected database name.");

  const expectedServer = {
    databaseName,
    serverAddress: process.env.WORKSPHERE_A07_TEST_EXPECTED_SERVER_ADDRESS,
    serverPort: Number(process.env.WORKSPHERE_A07_TEST_EXPECTED_SERVER_PORT),
    localInstanceId: process.env.WORKSPHERE_A07_TEST_EXPECTED_INSTANCE_ID
  };
  const identities = {
    app: resolveExpectedDatabaseIdentity({ ...expectedServer, roleName: "worksphere_app" }),
    worker: resolveExpectedDatabaseIdentity({ ...expectedServer, roleName: "worksphere_worker" }),
    migrator: resolveExpectedDatabaseIdentity({ ...expectedServer, roleName: "worksphere_migrator" })
  };
  const urls = {
    app: process.env.WORKSPHERE_A07_TEST_APP_DATABASE_URL,
    worker: process.env.WORKSPHERE_A07_TEST_WORKER_DATABASE_URL,
    migrator: process.env.WORKSPHERE_A07_TEST_MIGRATOR_DATABASE_URL
  };
  for (const [role, url] of Object.entries(urls)) {
    assert.ok(url, `An explicit ${role} database URL is required.`);
  }

  const configs = Object.fromEntries(await Promise.all(
    Object.entries(urls).map(async ([role, url]) => [role, await resolveLoopbackDatabaseConfig(url)])
  ));
  for (const role of Object.keys(configs)) {
    assert.equal(configs[role].database, databaseName, `${role} URL must target the exact disposable database`);
    assert.equal(configs[role].user, identities[role].roleName, `${role} URL must use its dedicated role`);
  }

  const { Pool } = pg;
  const rawPools = {
    app: new Pool({ ...configs.app, max: 2 }),
    worker: new Pool({ ...configs.worker, max: 4 }),
    migrator: new Pool({ ...configs.migrator, max: 2 })
  };
  const pools = Object.fromEntries(Object.entries(rawPools).map(([role, pool]) => [
    role, identityCheckedPool(pool, identities[role])
  ]));
  const fixtures = createTaskFixtureLedger();
  const markers = {
    organizationId: randomUUID(),
    organizationSlug: `a07-${randomUUID()}`,
    ownerId: randomUUID(),
    ownerEmail: `a07-owner-${randomUUID()}@example.test`,
    recipientId: randomUUID(),
    recipientEmail: `a07-recipient-${randomUUID()}@example.test`,
    projectName: `A07 project ${randomUUID()}`,
    taskTitle: `A07 assigned task ${randomUUID()}`
  };
  let targetVerified = false;
  let primaryFailure;
  const cleanupFailures = [];
  let leaseRow;

  try {
    const expectedMigrations = await Promise.all(["0006_task_management.sql", "0010_worker_outbox_access.sql"]
      .map(async (name) => {
        const migrationPath = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          `../../../database/migrations/${name}`
        );
        return {
          version: name.slice(0, 4),
          name,
          checksum: checksumMigration(await readFile(migrationPath, "utf8"))
        };
      }));
    const history = await queryVerified(pools.migrator, `
      SELECT version, name, checksum
      FROM worksphere_meta.schema_migrations
      WHERE version = ANY($1::text[])
    `, [expectedMigrations.map(({ version }) => version)]);
    assert.equal(history.rowCount, expectedMigrations.length,
      "migrations 0006 and 0010 must be applied separately before this test");
    for (const expected of expectedMigrations) {
      const recorded = history.rows.find(({ version }) => version === expected.version);
      assert.ok(recorded, `migration ${expected.version} must be recorded`);
      assert.equal(recorded.name, expected.name);
      assert.equal(recorded.checksum.trim(), expected.checksum,
        `recorded migration ${expected.version} checksum must match the local source`);
    }

    const serverVersion = await queryVerified(pools.migrator, `
      SELECT pg_catalog.current_setting('server_version_num')::integer AS version
    `);
    assert.ok(serverVersion.rows[0].version >= 170000 && serverVersion.rows[0].version < 180000,
      "A07 outbox integration requires PostgreSQL 17");

    const businessCounts = await queryVerified(pools.migrator, `
      SELECT
        (SELECT count(*) FROM public.organizations) AS organizations,
        (SELECT count(*) FROM public.users) AS users,
        (SELECT count(*) FROM public.organization_memberships) AS memberships,
        (SELECT count(*) FROM public.user_sessions) AS sessions,
        (SELECT count(*) FROM public.projects) AS projects,
        (SELECT count(*) FROM public.project_milestones) AS milestones,
        (SELECT count(*) FROM public.tasks) AS tasks,
        (SELECT count(*) FROM public.task_comments) AS comments,
        (SELECT count(*) FROM public.task_activity) AS activity,
        (SELECT count(*) FROM public.notification_outbox) AS outbox
    `);
    assert.ok(Object.values(businessCounts.rows[0]).every((count) => Number(count) === 0),
      "Refusing fixture writes unless all WorkSphere business tables are empty.");
    targetVerified = true;

    await assertWorkerRoleIsRestricted(pools.migrator);
    await assertDirectOutboxAccessDenied(pools);

    await createOutboxFixture(pools, fixtures, markers);
    const seededOutbox = await queryVerified(pools.migrator, `
      SELECT id, task_id, organization_id
      FROM public.notification_outbox
      WHERE task_id = $1 AND event_type = 'task.assigned'
    `, [fixtures.tasks[0].id]);
    assert.equal(seededOutbox.rowCount, 1, "task creation must have produced the actual seeded outbox row");
    rememberTaskFixture(fixtures, "outbox", {
      id: seededOutbox.rows[0].id,
      taskId: seededOutbox.rows[0].task_id,
      organizationId: seededOutbox.rows[0].organization_id
    });

    const storeA = new PostgresOutboxStore({
      pool: pools.worker,
      leaseSeconds: 60,
      retryBaseMs: 30_000,
      retryMaxMs: 30_000
    });
    const storeB = new PostgresOutboxStore({
      pool: pools.worker,
      leaseSeconds: 60,
      retryBaseMs: 30_000,
      retryMaxMs: 30_000
    });
    const context = {
      pools, fixtures, markers, storeA, storeB,
      addOutboxRow: (options) => addOutboxRow(pools.migrator, fixtures, markers, options)
    };

    await t.test("claims and acknowledges an actual task-generated outbox row", async () => {
      const claims = await storeA.claimBatch({ limit: 1 });
      assert.equal(claims.length, 1);
      assert.equal(claims[0].id, seededOutbox.rows[0].id);
      assert.equal(claims[0].attempt_count, 1);
      await storeA.markForwarded(claims[0].id, `a07-seeded-${randomUUID()}`, {
        claimToken: claims[0].claim_token
      });
    });

    await t.test("concurrent workers claim different rows without duplicates", async () => {
      const first = await context.addOutboxRow();
      const second = await context.addOutboxRow();
      const [claimsA, claimsB] = await Promise.all([
        storeA.claimBatch({ limit: 1 }),
        storeB.claimBatch({ limit: 1 })
      ]);
      assert.equal(claimsA.length, 1);
      assert.equal(claimsB.length, 1);
      assert.notEqual(claimsA[0].id, claimsB[0].id);
      assert.deepEqual(new Set([claimsA[0].id, claimsB[0].id]), new Set([first.id, second.id]));
      await Promise.all([
        storeA.markForwarded(claimsA[0].id, `a07-worker-a-${randomUUID()}`, { claimToken: claimsA[0].claim_token }),
        storeB.markForwarded(claimsB[0].id, `a07-worker-b-${randomUUID()}`, { claimToken: claimsB[0].claim_token })
      ]);
    });

    await t.test("reclaims an expired lease with a new claim token", async () => {
      const row = await context.addOutboxRow();
      const originalClaims = await storeA.claimBatch({ limit: 1 });
      assert.equal(originalClaims.length, 1);
      assert.equal(originalClaims[0].id, row.id);
      leaseRow = { id: row.id, staleToken: originalClaims[0].claim_token };

      await queryVerified(pools.migrator, `
        UPDATE public.notification_outbox
        SET claimed_until = pg_catalog.statement_timestamp() - interval '1 second'
        WHERE id = $1 AND claim_token = $2
      `, [row.id, leaseRow.staleToken]);
      const reclaimed = await storeB.claimBatch({ limit: 1 });
      assert.equal(reclaimed.length, 1);
      assert.equal(reclaimed[0].id, row.id);
      assert.notEqual(reclaimed[0].claim_token, leaseRow.staleToken);
      leaseRow.currentToken = reclaimed[0].claim_token;
    });

    await t.test("rejects acknowledgement using a stale claim token", async () => {
      await assert.rejects(
        storeA.markForwarded(leaseRow.id, `a07-stale-${randomUUID()}`, { claimToken: leaseRow.staleToken }),
        (error) => error?.code === "OUTBOX_CLAIM_LOST"
      );
    });

    await t.test("accepts acknowledgement using the current claim token", async () => {
      await storeB.markForwarded(leaseRow.id, `a07-current-${randomUUID()}`, {
        claimToken: leaseRow.currentToken
      });
      const state = await queryVerified(pools.migrator, `
        SELECT delivered_at IS NOT NULL AS delivered, claim_token, claimed_until
        FROM public.notification_outbox WHERE id = $1
      `, [leaseRow.id]);
      assert.equal(state.rows[0].delivered, true);
      assert.equal(state.rows[0].claim_token, null);
      assert.equal(state.rows[0].claimed_until, null);
    });

    await t.test("retryable failure releases the lease and schedules availability with backoff", async () => {
      const row = await context.addOutboxRow();
      const [claim] = await storeA.claimBatch({ limit: 1 });
      assert.equal(claim.id, row.id);
      assert.equal(await storeA.markFailed(row.id, "TEMPORARY_FAILURE", {
        retryable: true, claimToken: claim.claim_token, attemptCount: claim.attempt_count
      }), "retry_scheduled");

      const retryState = await queryVerified(pools.migrator, `
        SELECT attempt_count, available_at > pg_catalog.statement_timestamp() AS delayed,
               claimed_until, claim_token, last_error_code
        FROM public.notification_outbox WHERE id = $1
      `, [row.id]);
      assert.equal(retryState.rows[0].attempt_count, 1);
      assert.equal(retryState.rows[0].delayed, true);
      assert.equal(retryState.rows[0].claimed_until, null);
      assert.equal(retryState.rows[0].claim_token, null);
      assert.equal(retryState.rows[0].last_error_code, "TEMPORARY_FAILURE");

      await queryVerified(pools.migrator, `
        UPDATE public.notification_outbox
        SET available_at = pg_catalog.statement_timestamp()
        WHERE id = $1
      `, [row.id]);
      const [retriedClaim] = await storeB.claimBatch({ limit: 1 });
      assert.equal(retriedClaim.id, row.id);
      assert.equal(retriedClaim.attempt_count, 2);
      await storeB.markForwarded(row.id, `a07-retried-${randomUUID()}`, {
        claimToken: retriedClaim.claim_token
      });
    });

    await t.test("retry exhaustion moves a claimed row to dead-letter state", async () => {
      const row = await context.addOutboxRow({ maxAttempts: 1 });
      const [claim] = await storeA.claimBatch({ limit: 1 });
      assert.equal(claim.id, row.id);
      assert.equal(await storeA.markFailed(row.id, "RETRY_EXHAUSTED", {
        retryable: true, claimToken: claim.claim_token, attemptCount: claim.attempt_count
      }), "dead_lettered");
      await assertDeadLettered(pools.migrator, row.id, "RETRY_EXHAUSTED");
    });

    await t.test("permanent failure dead-letters a claimed row", async () => {
      const row = await context.addOutboxRow();
      const [claim] = await storeB.claimBatch({ limit: 1 });
      assert.equal(claim.id, row.id);
      assert.equal(await storeB.markPermanentFailure(row.id, "PERMANENT_FAILURE", {
        claimToken: claim.claim_token
      }), true);
      await assertDeadLettered(pools.migrator, row.id, "PERMANENT_FAILURE");
    });

    await t.test("expired claims at the attempt limit are dead-lettered", async () => {
      const row = await context.addOutboxRow({ maxAttempts: 1 });
      const [claim] = await storeA.claimBatch({ limit: 1 });
      assert.equal(claim.id, row.id);
      await queryVerified(pools.migrator, `
        UPDATE public.notification_outbox
        SET claimed_until = pg_catalog.statement_timestamp() - interval '1 second'
        WHERE id = $1 AND claim_token = $2
      `, [row.id, claim.claim_token]);

      assert.deepEqual(await storeB.claimBatch({ limit: 1 }), []);
      await assertDeadLettered(pools.migrator, row.id, "LEASE_EXPIRED");
    });

    await t.test("direct worker and application table access remains denied", async () => {
      await assertDirectOutboxAccessDenied(pools);
    });
  } catch (error) {
    primaryFailure = error;
  }

  if (targetVerified) {
    try {
      await captureFixtureRows(pools.migrator, fixtures, markers);
    } catch {
      cleanupFailures.push(new Error("A07 cleanup could not identify all uniquely owned fixture rows."));
    }

    for (const operation of buildTaskFixtureCleanupOperations(fixtures)) {
      if (operation.label === "milestones" && fixtures.tasks.length > 0) {
        try {
          const taskIds = fixtures.tasks.map(({ id }) => id);
          const organizationIds = fixtures.tasks.map(({ organizationId }) => organizationId);
          await queryVerified(pools.migrator, `
            DELETE FROM public.tasks AS task
            USING unnest($1::uuid[], $2::uuid[]) AS owned(id, organization_id)
            WHERE task.id = owned.id AND task.organization_id = owned.organization_id
          `, [taskIds, organizationIds]);
        } catch {
          cleanupFailures.push(new Error("A07 cleanup failed while removing owned tasks."));
        }
      }
      if (operation.params.some((values) => values.length > 0)) {
        try {
          await queryVerified(pools.migrator, operation.sql, operation.params);
        } catch {
          cleanupFailures.push(new Error(`A07 cleanup failed for ${operation.label}.`));
        }
      }
    }
  }

  const closeResults = await Promise.allSettled(Object.values(rawPools).map((pool) => pool.end()));
  for (const result of closeResults) {
    if (result.status === "rejected") cleanupFailures.push(new Error("An A07 integration PostgreSQL pool did not close cleanly."));
  }
  if (primaryFailure && cleanupFailures.length) {
    throw new AggregateError([primaryFailure, ...cleanupFailures],
      "A07 integration failed and one or more fixture cleanup actions also failed.");
  }
  if (primaryFailure) throw primaryFailure;
  if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "A07 integration cleanup did not complete.");
});

function identityCheckedPool(pool, expectedIdentity) {
  return {
    async connect() {
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        return client;
      } catch {
        client.release(new Error("A07 integration connection identity could not be verified."));
        throw new Error("A07 integration connection identity could not be verified.");
      }
    },
    async query(...args) {
      const client = await this.connect();
      try {
        return await client.query(...args);
      } finally {
        client.release();
      }
    }
  };
}

async function queryVerified(pool, sql, params = []) {
  return pool.query(sql, params);
}

async function assertWorkerRoleIsRestricted(migratorPool) {
  const role = await queryVerified(migratorPool, `
    SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit,
           rolbypassrls, rolreplication
    FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_worker'
  `);
  assert.equal(role.rowCount, 1);
  assert.equal(role.rows[0].rolcanlogin, true);
  for (const attribute of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolinherit", "rolbypassrls", "rolreplication"]) {
    assert.equal(role.rows[0][attribute], false, `worksphere_worker must not have ${attribute}`);
  }

  const memberships = await queryVerified(migratorPool, `
    SELECT count(*)::integer AS count
    FROM pg_catalog.pg_auth_members AS membership
    WHERE membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_worker')
       OR membership.roleid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_worker')
  `);
  assert.equal(memberships.rows[0].count, 0, "worksphere_worker must not have or grant role memberships");

  const privileges = await queryVerified(migratorPool, `
    SELECT
      pg_catalog.has_table_privilege('worksphere_worker', 'public.notification_outbox', 'SELECT') AS worker_select,
      pg_catalog.has_table_privilege('worksphere_worker', 'public.notification_outbox', 'INSERT') AS worker_insert,
      pg_catalog.has_table_privilege('worksphere_worker', 'public.notification_outbox', 'UPDATE') AS worker_update,
      pg_catalog.has_table_privilege('worksphere_worker', 'public.notification_outbox', 'DELETE') AS worker_delete,
      pg_catalog.has_table_privilege('worksphere_app', 'public.notification_outbox', 'SELECT') AS app_select,
      pg_catalog.has_table_privilege('worksphere_app', 'public.notification_outbox', 'INSERT') AS app_insert
  `);
  assert.deepEqual(privileges.rows[0], {
    worker_select: false, worker_insert: false, worker_update: false, worker_delete: false,
    app_select: false, app_insert: false
  });
}

async function assertDirectOutboxAccessDenied(pools) {
  for (const role of ["worker", "app"]) {
    await assert.rejects(
      pools[role].query("SELECT id FROM public.notification_outbox LIMIT 1"),
      (error) => error?.code === "42501"
    );
  }
}

async function createOutboxFixture(pools, fixtures, markers) {
  rememberTaskFixture(fixtures, "organizations", {
    id: markers.organizationId, slug: markers.organizationSlug
  });
  await queryVerified(pools.migrator, `
    INSERT INTO public.organizations (id, name, slug)
    VALUES ($1, $2, $3)
  `, [markers.organizationId, "A07 Outbox Integration", markers.organizationSlug]);

  for (const user of [
    { id: markers.ownerId, email: markers.ownerEmail, name: "A07 Owner", role: "owner" },
    { id: markers.recipientId, email: markers.recipientEmail, name: "A07 Recipient", role: "member" }
  ]) {
    rememberTaskFixture(fixtures, "users", { id: user.id, email: user.email });
    await queryVerified(pools.migrator, `
      INSERT INTO public.users (id, email, password_hash, full_name)
      VALUES ($1, $2, $3, $4)
    `, [user.id, user.email, "integration-placeholder-not-used-for-login", user.name]);
    rememberTaskFixture(fixtures, "memberships", {
      organizationId: markers.organizationId, userId: user.id
    });
    await queryVerified(pools.migrator, `
      INSERT INTO public.organization_memberships (organization_id, user_id, role)
      VALUES ($1, $2, $3::public.membership_role)
    `, [markers.organizationId, user.id, user.role]);
  }

  const tokenHash = randomBytes(32);
  const sessionId = randomUUID();
  rememberTaskFixture(fixtures, "sessions", { id: sessionId, userId: markers.ownerId });
  await queryVerified(pools.migrator, `
    INSERT INTO public.user_sessions (id, user_id, token_hash, expires_at)
    VALUES ($1, $2, $3, pg_catalog.statement_timestamp() + interval '1 hour')
  `, [sessionId, markers.ownerId, tokenHash]);

  const auth = { userId: markers.ownerId, sessionTokenHash: tokenHash.toString("hex") };
  const project = await createProject(pools.app, auth, markers.organizationId, { name: markers.projectName });
  rememberTaskFixture(fixtures, "projects", { id: project.id, organizationId: markers.organizationId });
  markers.projectId = project.id;

  const task = await createTask(pools.app, auth, markers.organizationId, project.id, {
    title: markers.taskTitle,
    assigneeUserId: markers.recipientId
  });
  markers.taskId = task.id;
  rememberTaskFixture(fixtures, "tasks", {
    id: task.id, organizationId: markers.organizationId, projectId: project.id
  });
}

async function addOutboxRow(migratorPool, fixtures, markers, { maxAttempts = 5 } = {}) {
  const idempotencyKey = `a07:${randomUUID()}`;
  const result = await queryVerified(migratorPool, `
    INSERT INTO public.notification_outbox
      (organization_id, task_id, project_id, recipient_user_id, created_by_user_id,
       idempotency_key, event_type, task_version, event_data, max_attempts)
    VALUES
      ($1, $2, $3, $4, $5, $6, 'task.assigned', 1,
       pg_catalog.jsonb_build_object('eventType', 'task.assigned', 'taskVersion', 1), $7)
    RETURNING id, task_id, organization_id
  `, [
    markers.organizationId, markers.taskId, markers.projectId, markers.recipientId,
    markers.ownerId, idempotencyKey, maxAttempts
  ]);
  const row = result.rows[0];
  rememberTaskFixture(fixtures, "outbox", {
    id: row.id, taskId: row.task_id, organizationId: row.organization_id
  });
  return row;
}

async function captureFixtureRows(migratorPool, fixtures, markers) {
  if (!markers.organizationId) return;
  if (markers.projectName) {
    const projects = await queryVerified(migratorPool, `
      SELECT id, organization_id FROM public.projects
      WHERE organization_id = $1 AND name = $2
    `, [markers.organizationId, markers.projectName]);
    for (const row of projects.rows) {
      rememberTaskFixture(fixtures, "projects", { id: row.id, organizationId: row.organization_id });
      markers.projectId = row.id;
    }
  }
  if (markers.taskTitle && markers.projectId) {
    const tasks = await queryVerified(migratorPool, `
      SELECT id, project_id, organization_id FROM public.tasks
      WHERE organization_id = $1 AND project_id = $2 AND title = $3
    `, [markers.organizationId, markers.projectId, markers.taskTitle]);
    for (const row of tasks.rows) {
      rememberTaskFixture(fixtures, "tasks", {
        id: row.id, projectId: row.project_id, organizationId: row.organization_id
      });
    }
  }
  if (fixtures.tasks.length === 0) return;

  for (const collection of ["outbox", "activity", "comments"]) {
    const table = collection === "outbox" ? "public.notification_outbox" :
      collection === "activity" ? "public.task_activity" : "public.task_comments";
    const rows = await queryVerified(migratorPool, `
      SELECT id, task_id, organization_id FROM ${table}
      WHERE task_id = ANY($1::uuid[])
    `, [fixtures.tasks.map(({ id }) => id)]);
    for (const row of rows.rows) {
      rememberTaskFixture(fixtures, collection, {
        id: row.id, taskId: row.task_id, organizationId: row.organization_id
      });
    }
  }
}

async function assertDeadLettered(migratorPool, id, expectedErrorCode) {
  const state = await queryVerified(migratorPool, `
    SELECT dead_lettered_at IS NOT NULL AS dead_lettered, delivered_at,
           claimed_until, claim_token, last_error_code
    FROM public.notification_outbox WHERE id = $1
  `, [id]);
  assert.equal(state.rowCount, 1);
  assert.equal(state.rows[0].dead_lettered, true);
  assert.equal(state.rows[0].delivered_at, null);
  assert.equal(state.rows[0].claimed_until, null);
  assert.equal(state.rows[0].claim_token, null);
  assert.equal(state.rows[0].last_error_code, expectedErrorCode);
}
