import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checksumMigration } from "../../src/db/migration-runner.js";
import { verifyDatabaseIdentity } from "../../src/db/destination-identity.js";
import { withTenantContext } from "../../src/db/tenant-context.js";
import { createInvitation, listInvitations, revokeInvitation, acceptInvitation } from "../../src/invitations/service.js";
import { createTeam, listTeams, updateTeamRecord, addTeamMember, updateTeamMemberRole, removeTeamMember } from "../../src/teams/service.js";
import { listOrganizationMembers } from "../../src/organizations/members.js";
import { OrganizationForbiddenError, OrganizationNotFoundError } from "../../src/organizations/errors.js";
import { resolveInvitationTeamIntegrationTargets } from "../invitations-teams-integration-safety.js";

const enabled = process.env.WORKSPHERE_RUN_INVITATION_TEAM_INTEGRATION === "1";
const localTest = enabled ? test : (name, callback) => test(name, {
  skip: "set WORKSPHERE_RUN_INVITATION_TEAM_INTEGRATION=1 only for the separately provisioned disposable PostgreSQL 17 invitation/team database"
}, callback);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

localTest("invitations and teams enforce roles, tenant boundaries, token privacy, and lifecycle", async () => {
  const target = await resolveInvitationTeamIntegrationTargets({
    appUrl: process.env.WORKSPHERE_INVITATION_TEAM_TEST_DATABASE_URL,
    migratorUrl: process.env.WORKSPHERE_INVITATION_TEAM_TEST_MIGRATOR_DATABASE_URL
  });
  const migrationPath = path.join(root, "database/migrations/0007_organization_invitations_and_teams.sql");
  const checksum = checksumMigration(await readFile(migrationPath, "utf8"));
  let rawAppPool;
  let rawMigratorPool;
  let appPool;
  let migratorPool;
  const fixture = { organizations: [], users: [], memberships: [], sessions: [], invitations: [], teams: [], teamMemberships: [] };
  let failure;

  try {
    const { Pool } = pg;
    rawAppPool = new Pool({ ...target.appConfig, max: 3 });
    rawMigratorPool = new Pool({ ...target.migratorConfig, max: 1 });
    appPool = identityCheckedPool(rawAppPool, target.appIdentity);
    migratorPool = identityCheckedPool(rawMigratorPool, target.migratorIdentity);

    const history = await query(migratorPool, "SELECT checksum FROM worksphere_meta.schema_migrations WHERE version = $1", ["0007"]);
    assert.equal(history.rowCount, 1, "migration 0007 must be applied separately before this suite");
    assert.equal(history.rows[0].checksum.trim(), checksum, "recorded migration 0007 checksum must match source");
    const version = await query(migratorPool, "SELECT pg_catalog.current_setting('server_version_num')::integer AS version");
    assert.ok(version.rows[0].version >= 170000 && version.rows[0].version < 180000, "requires PostgreSQL 17");
    const counts = await query(migratorPool, `
      SELECT (SELECT count(*) FROM public.organizations) AS organizations,
             (SELECT count(*) FROM public.users) AS users,
             (SELECT count(*) FROM public.organization_memberships) AS memberships,
             (SELECT count(*) FROM public.user_sessions) AS sessions,
             (SELECT count(*) FROM public.organization_invitations) AS invitations,
             (SELECT count(*) FROM public.teams) AS teams,
             (SELECT count(*) FROM public.team_memberships) AS team_memberships
    `);
    assert.ok(Object.values(counts.rows[0]).every((value) => value === "0" || value === 0),
      "refusing fixtures unless the dedicated disposable database is empty");
    const rls = await query(migratorPool, `
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_catalog.pg_class JOIN pg_catalog.pg_namespace ON pg_namespace.oid = pg_class.relnamespace
      WHERE nspname = 'public' AND relname = ANY($1::text[])
    `, [["organization_invitations", "teams", "team_memberships"]]);
    assert.equal(rls.rowCount, 3);
    for (const row of rls.rows) {
      assert.equal(row.relrowsecurity, true);
      assert.equal(row.relforcerowsecurity, true);
    }

    const marker = randomUUID();
    const organizationA = await insertOrganization(migratorPool, fixture, "invite-team-a-" + marker);
    const organizationB = await insertOrganization(migratorPool, fixture, "invite-team-b-" + marker);
    const owner = await insertUser(migratorPool, fixture, "invite-owner-" + marker + "@example.test");
    const admin = await insertUser(migratorPool, fixture, "invite-admin-" + marker + "@example.test");
    const manager = await insertUser(migratorPool, fixture, "invite-manager-" + marker + "@example.test");
    const member = await insertUser(migratorPool, fixture, "invite-member-" + marker + "@example.test");
    const invitee = await insertUser(migratorPool, fixture, "invite-target-" + marker + "@example.test");
    const expiredInvitee = await insertUser(migratorPool, fixture, "invite-expired-" + marker + "@example.test");
    const outside = await insertUser(migratorPool, fixture, "invite-outside-" + marker + "@example.test");
    for (const [user, organizationId, role] of [
      [owner, organizationA, "owner"], [admin, organizationA, "admin"],
      [manager, organizationA, "manager"], [member, organizationA, "member"],
      [outside, organizationB, "owner"]
    ]) await insertMembership(migratorPool, fixture, user.id, organizationId, role);
    for (const user of [owner, admin, manager, member, invitee, expiredInvitee, outside]) user.auth = await insertSession(migratorPool, fixture, user.id);

    const privileges = await query(migratorPool, `
      SELECT pg_catalog.has_table_privilege('worksphere_app', 'public.organization_invitations', 'DELETE') AS invitation_delete,
             pg_catalog.has_column_privilege('worksphere_app', 'public.organization_invitations', 'token_digest', 'SELECT') AS token_digest_read,
             pg_catalog.has_table_privilege('worksphere_app', 'public.organization_memberships', 'INSERT') AS membership_insert
    `);
    assert.deepEqual(privileges.rows[0], { invitation_delete: false, token_digest_read: false, membership_insert: false });
    await assert.rejects(withTenantContext(appPool, { sessionTokenHash: member.auth.sessionTokenHash, organizationId: organizationA }, (client) => client.query(
      "INSERT INTO public.teams (organization_id, name, created_by_user_id) VALUES ($1, $2, $3)",
      [organizationA, "Direct unauthorized team", member.id]
    )), (error) => error.code === "42501", "direct application SQL must not bypass team-manager authorization");
    await assert.rejects(withTenantContext(appPool, { sessionTokenHash: manager.auth.sessionTokenHash, organizationId: organizationA }, (client) => client.query(
      "INSERT INTO public.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')",
      [organizationA, invitee.id]
    )), (error) => error.code === "42501", "membership writes remain unavailable to the application role");

    const ownerOnlyInvite = await createInvitation(appPool, owner.auth, organizationA, {
      email: "owner-role-" + marker + "@example.test", role: "owner"
    });
    fixture.invitations.push({ id: ownerOnlyInvite.invitation.id, organizationId: organizationA });
    await assert.rejects(createInvitation(appPool, admin.auth, organizationA, {
      email: "forbidden-owner-" + marker + "@example.test", role: "owner"
    }), OrganizationForbiddenError);
    const managerInvite = await createInvitation(appPool, admin.auth, organizationA, {
      email: "manager-role-" + marker + "@example.test", role: "manager"
    });
    fixture.invitations.push({ id: managerInvite.invitation.id, organizationId: organizationA });
    const visibleToAdmin = await listInvitations(appPool, admin.auth, organizationA);
    assert.ok(visibleToAdmin.invitations.every((invitation) => invitation.role === "manager" || invitation.role === "member"),
      "admins must not read owner/admin invitation records");
    await assert.rejects(createInvitation(appPool, manager.auth, organizationA, {
      email: "manager-forbidden-" + marker + "@example.test", role: "member"
    }), OrganizationForbiddenError);
    const revoke = await revokeInvitation(appPool, admin.auth, organizationA, managerInvite.invitation.id);
    assert.equal(revoke.status, "revoked");

    const acceptance = await createInvitation(appPool, owner.auth, organizationA, { email: invitee.email, role: "member" });
    fixture.invitations.push({ id: acceptance.invitation.id, organizationId: organizationA });
    assert.match(acceptance.acceptanceToken, /^[A-Za-z0-9_-]{43}$/);
    const acceptanceRow = await query(migratorPool,
      "SELECT token_digest FROM public.organization_invitations WHERE id = $1", [acceptance.invitation.id]);
    assert.deepEqual(acceptanceRow.rows[0].token_digest,
      createHash("sha256").update(acceptance.acceptanceToken, "utf8").digest(), "database stores only token digest");
    const accepted = await acceptInvitation(appPool, invitee.auth, { token: acceptance.acceptanceToken });
    assert.equal(accepted.membership.organizationId, organizationA);
    assert.equal(accepted.membership.role, "member");
    fixture.memberships.push({ organizationId: organizationA, userId: invitee.id });
    await assert.rejects(acceptInvitation(appPool, invitee.auth, { token: acceptance.acceptanceToken }), OrganizationNotFoundError);

    const expiredInvitation = await createInvitation(appPool, owner.auth, organizationA, { email: expiredInvitee.email, role: "member" });
    fixture.invitations.push({ id: expiredInvitation.invitation.id, organizationId: organizationA });
    await query(migratorPool,
      "UPDATE public.organization_invitations SET created_at = pg_catalog.statement_timestamp() - interval '8 days', expires_at = pg_catalog.statement_timestamp() - interval '1 day' WHERE organization_id = $1 AND id = $2",
      [organizationA, expiredInvitation.invitation.id]);
    const expiredList = await listInvitations(appPool, owner.auth, organizationA, { status: "expired" });
    assert.ok(expiredList.invitations.some((entry) => entry.id === expiredInvitation.invitation.id));
    await assert.rejects(acceptInvitation(appPool, expiredInvitee.auth, { token: expiredInvitation.acceptanceToken }), OrganizationNotFoundError);

    const team = await createTeam(appPool, manager.auth, organizationA, { name: "Project delivery" });
    fixture.teams.push({ id: team.id, organizationId: organizationA });
    const updatedTeam = await updateTeamRecord(appPool, manager.auth, organizationA, team.id, { description: "Shared delivery team" });
    assert.equal(updatedTeam.description, "Shared delivery team");
    const list = await listTeams(appPool, member.auth, organizationA);
    assert.equal(list.items.length, 1);
    const teamMember = await addTeamMember(appPool, manager.auth, organizationA, team.id, { userId: member.id, role: "lead" });
    fixture.teamMemberships.push({ organizationId: organizationA, teamId: team.id, userId: member.id });
    assert.equal(teamMember.role, "lead");
    assert.equal((await listOrganizationMembers(appPool, manager.auth, organizationA)).members.length, 5);
    await assert.rejects(createTeam(appPool, member.auth, organizationA, { name: "Denied" }), OrganizationForbiddenError);
    await assert.rejects(addTeamMember(appPool, manager.auth, organizationA, team.id, { userId: outside.id, role: "member" }), OrganizationNotFoundError);
    await assert.rejects(listTeams(appPool, outside.auth, organizationA), OrganizationNotFoundError);
    const changed = await updateTeamMemberRole(appPool, owner.auth, organizationA, team.id, member.id, { role: "member" });
    assert.equal(changed.role, "member");
    await removeTeamMember(appPool, admin.auth, organizationA, team.id, member.id);
    fixture.teamMemberships = fixture.teamMemberships.filter((entry) => entry.userId !== member.id);
  } catch (error) {
    failure = error;
  }

  const cleanupErrors = [];
  if (migratorPool) {
    const cleanup = [
      ["team memberships", "DELETE FROM public.team_memberships WHERE (organization_id, team_id, user_id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[])) RETURNING user_id",
        [fixture.teamMemberships.map((row) => row.organizationId), fixture.teamMemberships.map((row) => row.teamId), fixture.teamMemberships.map((row) => row.userId)]],
      ["invitations", "DELETE FROM public.organization_invitations WHERE (organization_id, id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[])) RETURNING id",
        [fixture.invitations.map((row) => row.organizationId), fixture.invitations.map((row) => row.id)]],
      ["teams", "DELETE FROM public.teams WHERE (organization_id, id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[])) RETURNING id",
        [fixture.teams.map((row) => row.organizationId), fixture.teams.map((row) => row.id)]],
      ["sessions", "DELETE FROM public.user_sessions WHERE (user_id, id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[])) RETURNING id",
        [fixture.sessions.map((row) => row.userId), fixture.sessions.map((row) => row.id)]],
      ["memberships", "DELETE FROM public.organization_memberships WHERE (organization_id, user_id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[])) RETURNING user_id",
        [fixture.memberships.map((row) => row.organizationId), fixture.memberships.map((row) => row.userId)]],
      ["organizations", "DELETE FROM public.organizations WHERE id = ANY($1::uuid[]) RETURNING id",
        [fixture.organizations.map((row) => row.id)]],
      ["users", "DELETE FROM public.users WHERE id = ANY($1::uuid[]) RETURNING id",
        [fixture.users.map((row) => row.id)]]
    ];
    for (const [label, sql, params] of cleanup) {
      if (!params.length || params[0].length === 0) continue;
      try {
        const result = await query(migratorPool, sql, params);
        const expected = params[0].length;
        if (result.rowCount !== expected) cleanupErrors.push(new Error("Integration cleanup row count mismatch for " + label + "."));
      } catch {
        cleanupErrors.push(new Error("Integration cleanup failed for " + label + "."));
      }
    }
  }
  for (const pool of [rawAppPool, rawMigratorPool]) {
    if (pool) { try { await pool.end(); } catch { cleanupErrors.push(new Error("Integration pool shutdown failed.")); } }
  }
  if (failure && cleanupErrors.length) throw new AggregateError([failure, ...cleanupErrors], "Invitation/team test and exact fixture cleanup failed.");
  if (failure) throw failure;
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Invitation/team fixture cleanup failed.");
});

function identityCheckedPool(pool, identity) {
  return { async connect() {
    const client = await pool.connect();
    try { await verifyDatabaseIdentity(client, identity); return client; }
    catch { client.release(new Error("Invitation/team database identity verification failed.")); throw new Error("Invitation/team database identity verification failed."); }
  } };
}

async function query(pool, sql, params = []) {
  const client = await pool.connect();
  try { return await client.query(sql, params); }
  finally { client.release(); }
}

async function insertOrganization(pool, fixture, slug) {
  const id = randomUUID();
  const result = await query(pool, "INSERT INTO public.organizations (id, name, slug) VALUES ($1, $2, $3) RETURNING id", [id, "Invitation team test", slug]);
  assert.equal(result.rowCount, 1);
  fixture.organizations.push({ id });
  return id;
}

async function insertUser(pool, fixture, email) {
  const id = randomUUID();
  const result = await query(pool, "INSERT INTO public.users (id, email, password_hash, full_name) VALUES ($1, $2, $3, $4) RETURNING id",
    [id, email, "integration-test-placeholder-not-used-for-login", "Integration test"]);
  assert.equal(result.rowCount, 1);
  fixture.users.push({ id });
  return { id, email };
}

async function insertMembership(pool, fixture, userId, organizationId, role) {
  const result = await query(pool, "INSERT INTO public.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3::public.membership_role) RETURNING user_id",
    [organizationId, userId, role]);
  assert.equal(result.rowCount, 1);
  fixture.memberships.push({ organizationId, userId });
}

async function insertSession(pool, fixture, userId) {
  const tokenHash = randomBytes(32);
  const id = randomUUID();
  const result = await query(pool, "INSERT INTO public.user_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, pg_catalog.statement_timestamp() + interval '1 hour') RETURNING id",
    [id, userId, tokenHash]);
  assert.equal(result.rowCount, 1);
  fixture.sessions.push({ id, userId });
  return { sessionTokenHash: tokenHash.toString("hex") };
}
