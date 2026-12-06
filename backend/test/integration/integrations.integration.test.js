import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checksumMigration, resolveLoopbackDatabaseConfig } from "../../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity, verifyDatabaseIdentity } from "../../src/db/destination-identity.js";
import { withOrganizationContext } from "../../src/organizations/authorization.js";
import { createIntegrationSecretCipher } from "../../src/integrations/encryption.js";
import { PostgresIntegrationStore, PostgresWebhookReplayStore } from "../../src/integrations/postgres-store.js";

const enabled = process.env.WORKSPHERE_RUN_INTEGRATIONS_INTEGRATION === "1";
const targetDatabase = process.env.WORKSPHERE_INTEGRATIONS_TEST_EXPECTED_DATABASE;
const confirmDisposableDb = process.env.WORKSPHERE_INTEGRATIONS_TEST_CONFIRM_DISPOSABLE_DATABASE;
const appUrl = process.env.WORKSPHERE_INTEGRATIONS_TEST_DATABASE_URL;
const adminUrl = process.env.WORKSPHERE_INTEGRATIONS_TEST_ADMIN_DATABASE_URL;
const localServerAddress = process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_ADDRESS;
const localServerPort = Number(process.env.WORKSPHERE_EXPECTED_LOCAL_SERVER_PORT);
const localInstanceId = process.env.WORKSPHERE_EXPECTED_LOCAL_INSTANCE_ID;

const gatedTest = enabled
  ? test
  : (name, cb) => test(name, {
      skip: "set WORKSPHERE_RUN_INTEGRATIONS_INTEGRATION=1 only for an isolated disposable PostgreSQL 17 database with migration 0011 applied"
    }, cb);

const DISPOSABLE_DB_NAME_PATTERN = /^worksphere_[a-z0-9_]*test_[0-9a-f]{32}$/;

function createIdentityCheckedPool(pool, expectedIdentity) {
  let verified = false;
  return {
    async verify() {
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        verified = true;
      } finally {
        client.release();
      }
    },
    async connect() {
      assert.equal(verified, true);
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      }
    },
    async query(sql, params) {
      assert.equal(verified, true);
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        return await client.query(sql, params);
      } finally {
        client.release();
      }
    },
    end() { return pool.end(); }
  };
}

gatedTest("migration 0011 enforces column-level secret hiding, tenant RLS, RBAC, and integration-scoped replay ledger", async () => {
  assert.ok(appUrl && adminUrl && targetDatabase, "Missing integrations test DB URLs");
  assert.match(targetDatabase, DISPOSABLE_DB_NAME_PATTERN, "Must run only against a dedicated disposable test database");
  assert.equal(
    confirmDisposableDb,
    targetDatabase,
    "Set WORKSPHERE_INTEGRATIONS_TEST_CONFIRM_DISPOSABLE_DATABASE to the exact expected disposable database name"
  );

  const migrationPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations/0011_tenant_integrations.sql");
  const expectedChecksum = checksumMigration(await readFile(migrationPath, "utf8"));
  const endpoint = { serverAddress: localServerAddress, serverPort: localServerPort, localInstanceId };
  const [appConfig, adminConfig] = await Promise.all([
    resolveLoopbackDatabaseConfig(appUrl),
    resolveLoopbackDatabaseConfig(adminUrl)
  ]);
  for (const [role, cfg] of [
    ["worksphere_app", appConfig],
    ["worksphere_migrator", adminConfig]
  ]) {
    assert.equal(cfg.database, targetDatabase, `${role} URL must target ${targetDatabase}`);
    assert.equal(cfg.user, role, `${role} URL must connect as ${role}`);
  }

  const { Pool } = pg;
  const appPool = createIdentityCheckedPool(new Pool({ ...appConfig, max: 2 }), resolveExpectedDatabaseIdentity({ databaseName: targetDatabase, roleName: "worksphere_app", ...endpoint }));
  const adminPool = createIdentityCheckedPool(new Pool({ ...adminConfig, max: 2 }), resolveExpectedDatabaseIdentity({ databaseName: targetDatabase, roleName: "worksphere_migrator", ...endpoint }));

  const suffix = randomUUID();
  const created = { orgs: [], users: [] };
  let targetVerified = false;
  let primaryFailure = null;

  try {
    await Promise.all([appPool.verify(), adminPool.verify()]);

    const serverVersion = await adminPool.query(
      "SELECT pg_catalog.current_setting('server_version_num')::integer AS version"
    );
    assert.ok(
      serverVersion.rows[0].version >= 170000 && serverVersion.rows[0].version < 180000,
      "Integrations integration tests require PostgreSQL 17"
    );

    const migrationRow = await adminPool.query(
      "SELECT checksum FROM worksphere_meta.schema_migrations WHERE version = '0011'"
    );
    assert.equal(migrationRow.rowCount, 1, "migration 0011 must be applied separately before running this test");
    assert.equal(migrationRow.rows[0].checksum.trim(), expectedChecksum);

    const businessCounts = await adminPool.query(`
      SELECT
        (SELECT count(*) FROM public.organizations) AS organizations,
        (SELECT count(*) FROM public.users) AS users,
        (SELECT count(*) FROM public.organization_memberships) AS memberships,
        (SELECT count(*) FROM public.user_sessions) AS sessions,
        (SELECT count(*) FROM public.tenant_integrations) AS integrations,
        (SELECT count(*) FROM public.webhook_replay_ledger) AS replay_ledger
    `);
    assert.ok(
      Object.values(businessCounts.rows[0]).every((count) => Number(count) === 0),
      "Refusing fixture writes unless all WorkSphere business and integration tables are empty"
    );
    targetVerified = true;

    // Ordinary SELECT privileges exclude encrypted_signing_secret and encryption_key_id
    const privs = await appPool.query(`
      SELECT
        pg_catalog.has_column_privilege(current_user, 'public.tenant_integrations', 'encrypted_signing_secret', 'SELECT') AS app_select_ciphertext,
        pg_catalog.has_column_privilege(current_user, 'public.tenant_integrations', 'encryption_key_id', 'SELECT') AS app_select_key_id,
        pg_catalog.has_column_privilege(current_user, 'public.tenant_integrations', 'secret_fingerprint', 'SELECT') AS app_select_fingerprint,
        pg_catalog.has_table_privilege(current_user, 'public.webhook_replay_ledger', 'SELECT') AS app_select_replay
    `);
    assert.deepEqual(privs.rows[0], {
      app_select_ciphertext: false,
      app_select_key_id: false,
      app_select_fingerprint: true,
      app_select_replay: false
    });

    const orgA = (await adminPool.query("INSERT INTO public.organizations (name, slug) VALUES ($1, $2) RETURNING id", [`IntOrgA-${suffix}`, `int-org-a-${suffix}`])).rows[0].id;
    created.orgs.push(orgA);
    const orgB = (await adminPool.query("INSERT INTO public.organizations (name, slug) VALUES ($1, $2) RETURNING id", [`IntOrgB-${suffix}`, `int-org-b-${suffix}`])).rows[0].id;
    created.orgs.push(orgB);

    const ownerA = (await adminPool.query("INSERT INTO public.users (email, password_hash, full_name) VALUES ($1, 'h', 'Owner A') RETURNING id", [`int-owner-${suffix}@example.test`])).rows[0].id;
    created.users.push(ownerA);
    const memberA = (await adminPool.query("INSERT INTO public.users (email, password_hash, full_name) VALUES ($1, 'h', 'Member A') RETURNING id", [`int-member-${suffix}@example.test`])).rows[0].id;
    created.users.push(memberA);

    await adminPool.query("INSERT INTO public.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')", [orgA, ownerA]);
    await adminPool.query("INSERT INTO public.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')", [orgA, memberA]);

    const hashOwner = randomBytes(32);
    const hashMember = randomBytes(32);
    await adminPool.query("INSERT INTO public.user_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')", [ownerA, hashOwner]);
    await adminPool.query("INSERT INTO public.user_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')", [memberA, hashMember]);

    const cipher = createIntegrationSecretCipher({ activeKeyId: "test-k1", activeKey: randomBytes(32) });
    const store = new PostgresIntegrationStore({ pool: appPool, secretCipher: cipher });
    const replayStore = new PostgresWebhookReplayStore({ pool: appPool, ttlSeconds: 300 });

    const createdRecord = await withOrganizationContext(
      appPool,
      { sessionTokenHash: hashOwner.toString("hex") },
      orgA,
      (client) => store.register({
        organizationId: orgA,
        provider: "webhook",
        name: "Live DB Webhook",
        targetUrl: "https://hooks.partner.example/live",
        events: ["task.assigned"],
        signingSecret: "super-secret-pg-test-value-1234",
        createdByUserId: ownerA
      }, { client })
    );
    assert.equal(createdRecord.signingSecret, undefined);

    // Non-admin member cannot read or insert integrations under FORCE RLS
    await assert.rejects(
      withOrganizationContext(
        appPool,
        { sessionTokenHash: hashMember.toString("hex") },
        orgA,
        (client) => store.register({
          organizationId: orgA,
          provider: "webhook",
          name: "Member Forbidden",
          targetUrl: "https://hooks.partner.example/no",
          events: ["task.assigned"],
          signingSecret: "member-forbidden-secret-1234",
          createdByUserId: memberA
        }, { client })
      ),
      (err) => err.code === "42501"
    );

    // Multiple active integrations for same provider fail closed on un-scoped lookup and resolve strictly by ID
    const gh1 = await withOrganizationContext(
      appPool,
      { sessionTokenHash: hashOwner.toString("hex") },
      orgA,
      (client) => store.register({
        organizationId: orgA,
        provider: "github",
        name: "Live GH 1",
        targetUrl: null,
        events: ["task.created"],
        signingSecret: "github-secret-one-pg-test-1234",
        createdByUserId: ownerA
      }, { client })
    );
    const singleLookup = await store.findInboundProviderSecret(orgA, "github");
    assert.equal(singleLookup.id, gh1.id);

    const gh2 = await withOrganizationContext(
      appPool,
      { sessionTokenHash: hashOwner.toString("hex") },
      orgA,
      (client) => store.register({
        organizationId: orgA,
        provider: "github",
        name: "Live GH 2",
        targetUrl: null,
        events: ["task.assigned"],
        signingSecret: "github-secret-two-pg-test-5678",
        createdByUserId: ownerA
      }, { client })
    );
    assert.deepEqual(await store.findInboundProviderSecret(orgA, "github"), { ambiguous: true });
    assert.equal((await store.findInboundProviderSecret(orgA, "github", { integrationId: gh2.id })).id, gh2.id);
    assert.equal(await store.findInboundProviderSecret(orgB, "github", { integrationId: gh2.id }), null);

    // Concurrent replay check ensures exactly 1 acceptance and 1 DUPLICATE_DELIVERY for same integrationId
    const [r1, r2] = await Promise.all([
      replayStore.recordOnce({ provider: "worksphere", organizationId: orgA, integrationId: createdRecord.id, deliveryId: `deliv-${suffix}` }),
      replayStore.recordOnce({ provider: "worksphere", organizationId: orgA, integrationId: createdRecord.id, deliveryId: `deliv-${suffix}` })
    ]);
    assert.equal([r1.accepted, r2.accepted].filter(Boolean).length, 1);

    // Two different integrations in the SAME tenant accept the SAME delivery_id independently,
    // while replaying within the same integration fails with DUPLICATE_DELIVERY.
    const sharedDeliveryId = `shared-gh-${suffix}`;
    assert.deepEqual(
      await replayStore.recordOnce({ provider: "github", organizationId: orgA, integrationId: gh1.id, deliveryId: sharedDeliveryId }),
      { accepted: true, reason: "RECORDED" }
    );
    assert.deepEqual(
      await replayStore.recordOnce({ provider: "github", organizationId: orgA, integrationId: gh2.id, deliveryId: sharedDeliveryId }),
      { accepted: true, reason: "RECORDED" }
    );
    assert.deepEqual(
      await replayStore.recordOnce({ provider: "github", organizationId: orgA, integrationId: gh1.id, deliveryId: sharedDeliveryId }),
      { accepted: false, reason: "DUPLICATE_DELIVERY" }
    );
    // Cross-tenant integrationId fails closed with INVALID_INTEGRATION
    assert.deepEqual(
      await replayStore.recordOnce({ provider: "github", organizationId: orgB, integrationId: gh1.id, deliveryId: `cross-${suffix}` }),
      { accepted: false, reason: "INVALID_INTEGRATION" }
    );

    // Soft revocation hides from listByOrganization, disables delivery/inbound lookup, and prevents reactivation
    const revoked = await withOrganizationContext(
      appPool,
      { sessionTokenHash: hashOwner.toString("hex") },
      orgA,
      (client) => store.revoke(orgA, createdRecord.id, { client })
    );
    assert.equal(revoked, true);
    const activeAfterRevoke = await withOrganizationContext(
      appPool,
      { sessionTokenHash: hashOwner.toString("hex") },
      orgA,
      (client) => store.getForDelivery(orgA, createdRecord.id, { client })
    );
    assert.equal(activeAfterRevoke, null);
    assert.equal(await store.findInboundProviderSecret(orgA, "worksphere", { integrationId: createdRecord.id }), null);
    const reactivateAttempt = await withOrganizationContext(
      appPool,
      { sessionTokenHash: hashOwner.toString("hex") },
      orgA,
      (client) => client.query("UPDATE public.tenant_integrations SET status = 'active', revoked_at = NULL WHERE id = $1", [createdRecord.id])
    );
    assert.equal(reactivateAttempt.rowCount, 0);
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    if (targetVerified && created.orgs.length > 0) {
      for (const [label, sql, params] of [
        ["webhook_replay_ledger", "DELETE FROM public.webhook_replay_ledger WHERE organization_id = ANY($1::uuid[])", [created.orgs]],
        ["tenant_integrations", "DELETE FROM public.tenant_integrations WHERE organization_id = ANY($1::uuid[])", [created.orgs]],
        ["organization_memberships", "DELETE FROM public.organization_memberships WHERE organization_id = ANY($1::uuid[])", [created.orgs]]
      ]) {
        try {
          await adminPool.query(sql, params);
        } catch (cleanupError) {
          cleanupErrors.push(new Error(`Cleanup failed for ${label}: ${cleanupError.message}`));
        }
      }
    }
    if (targetVerified && created.users.length > 0) {
      for (const [label, sql, params] of [
        ["user_sessions", "DELETE FROM public.user_sessions WHERE user_id = ANY($1::uuid[])", [created.users]],
        ["users", "DELETE FROM public.users WHERE id = ANY($1::uuid[])", [created.users]]
      ]) {
        try {
          await adminPool.query(sql, params);
        } catch (cleanupError) {
          cleanupErrors.push(new Error(`Cleanup failed for ${label}: ${cleanupError.message}`));
        }
      }
    }
    if (targetVerified && created.orgs.length > 0) {
      try {
        await adminPool.query("DELETE FROM public.organizations WHERE id = ANY($1::uuid[])", [created.orgs]);
      } catch (cleanupError) {
        cleanupErrors.push(new Error(`Cleanup failed for organizations: ${cleanupError.message}`));
      }
    }
    try {
      await Promise.all([appPool.end(), adminPool.end()]);
    } catch (closeError) {
      cleanupErrors.push(new Error(`Pool close failed: ${closeError.message}`));
    }
    if (cleanupErrors.length > 0) {
      if (primaryFailure) {
        primaryFailure.message = `${primaryFailure.message} (cleanup errors: ${cleanupErrors.map((e) => e.message).join("; ")})`;
      } else {
        throw new AggregateError(cleanupErrors, "A08 integrations cleanup failed.");
      }
    }
  }
});
