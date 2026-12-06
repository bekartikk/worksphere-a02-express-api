import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  acceptInvitation, createInvitation, listInvitations, revokeInvitation
} from "../../src/invitations/service.js";
import {
  OrganizationConflictError, OrganizationForbiddenError, OrganizationNotFoundError
} from "../../src/organizations/errors.js";
import {
  addTeamMember, createTeam, updateTeamMemberRole
} from "../../src/teams/service.js";
import { TeamForbiddenError } from "../../src/teams/service.js";
import { listOrganizationMembers } from "../../src/organizations/members.js";

const organizationId = "f7052c31-21b3-4de5-9f5c-2d12e7a4db21";
const actorId = "11052c31-21b3-4de5-9f5c-2d12e7a4db21";
const teamId = "22052c31-21b3-4de5-9f5c-2d12e7a4db21";
const sessionTokenHash = "a".repeat(64);
const auth = { sessionTokenHash };

function fakePool({ role = "owner", invitationResult = "accepted", throwOn = null } = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, params });
      if (throwOn && normalized.includes(throwOn.match)) throw throwOn.error;
      if (normalized.includes("is_current_member")) return { rows: [{ is_member: true }] };
      if (normalized.includes("membership.role::text AS role")) return { rows: [{ role, actor_id: actorId }] };
      if (normalized.startsWith("INSERT INTO public.organization_invitations")) return {
        rows: [{
          id: "invite-1", organization_id: organizationId, email: "member@example.test",
          invited_role: "member", invited_by_user_id: actorId, created_at: new Date("2026-12-03T00:00:00Z"),
          expires_at: new Date("2026-12-10T00:00:00Z"), accepted_at: null, accepted_by_user_id: null,
          revoked_at: null, revoked_by_user_id: null
        }]
      };
      if (normalized.includes("accept_organization_invitation")) return {
        rows: [{ outcome: invitationResult, organization_id: organizationId, invited_role: "member", joined_at: new Date("2026-12-03T00:00:00Z") }]
      };
      if (normalized.startsWith("SELECT id, organization_id, email, invited_role")) return { rows: [] };
      if (normalized.startsWith("UPDATE public.organization_invitations")) return { rows: [] };
      if (normalized.startsWith("SELECT id FROM public.teams")) return { rows: [{ id: teamId }], rowCount: 1 };
      if (normalized.startsWith("INSERT INTO public.teams")) return {
        rows: [{ id: teamId, organization_id: organizationId, name: "Platform", description: null, created_by_user_id: actorId }]
      };
      if (normalized.includes("list_manageable_organization_members")) return {
        rows: [{ user_id: actorId, full_name: "Member", membership_role: role, joined_at: new Date("2026-12-03T00:00:00Z") }]
      };
      if (normalized.startsWith("INSERT INTO public.team_memberships")) return {
        rows: [{ organization_id: organizationId, team_id: teamId, user_id: actorId, team_role: "lead", added_by_user_id: actorId }]
      };
      if (normalized.startsWith("UPDATE public.team_memberships")) return {
        rows: [{ organization_id: organizationId, team_id: teamId, user_id: actorId, team_role: "member", added_by_user_id: actorId }]
      };
      return { rows: [] };
    },
    release() {}
  };
  return { calls, pool: { connect: async () => client } };
}

test("invitation creation stores only the SHA-256 digest and returns the token once", async () => {
  const fake = fakePool();
  const result = await createInvitation(fake.pool, auth, organizationId, {
    email: "Member@Example.Test", role: "member"
  });
  assert.match(result.acceptanceToken, /^[A-Za-z0-9_-]{43}$/);
  const insert = fake.calls.find(({ sql }) => sql.startsWith("INSERT INTO public.organization_invitations"));
  assert.ok(insert);
  assert.deepEqual(insert.params[3], createHash("sha256").update(result.acceptanceToken).digest());
  assert.equal(JSON.stringify(insert.params).includes(result.acceptanceToken), false);
  assert.equal(result.invitation.email, "member@example.test");
  assert.equal(JSON.stringify(result).includes("token_digest"), false);
});

test("admins cannot create owner invitations", async () => {
  const fake = fakePool({ role: "admin" });
  await assert.rejects(createInvitation(fake.pool, auth, organizationId, {
    email: "owner@example.test", role: "owner"
  }), OrganizationForbiddenError);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("INSERT INTO public.organization_invitations")), false);
});

test("invitation acceptance sends a digest to the session-derived database function", async () => {
  const fake = fakePool();
  const token = Buffer.alloc(32, 8).toString("base64url");
  const result = await acceptInvitation(fake.pool, auth, { token });
  const call = fake.calls.find(({ sql }) => sql.includes("accept_organization_invitation"));
  assert.deepEqual(call.params, [createHash("sha256").update(token).digest()]);
  assert.equal(JSON.stringify(call.params).includes(token), false);
  assert.deepEqual(result.membership, {
    organizationId, role: "member", joinedAt: "2026-12-03T00:00:00.000Z"
  });
});

test("expired, revoked, consumed, or unknown invitation tokens return the same non-disclosing response", async () => {
  const fake = fakePool({ invitationResult: "unavailable" });
  await assert.rejects(acceptInvitation(fake.pool, auth, { token: Buffer.alloc(32, 8).toString("base64url") }), OrganizationNotFoundError);
});

test("duplicate invitation constraint is mapped to a safe conflict", async () => {
  const error = Object.assign(new Error("duplicate"), { code: "23505" });
  const fake = fakePool({ throwOn: { match: "INSERT INTO public.organization_invitations", error } });
  await assert.rejects(createInvitation(fake.pool, auth, organizationId, { email: "m@example.test", role: "member" }), OrganizationConflictError);
});

test("team managers may create teams and members are denied before INSERT", async () => {
  const manager = fakePool({ role: "manager" });
  const created = await createTeam(manager.pool, auth, organizationId, { name: "Platform" });
  assert.equal(created.name, "Platform");
  assert.ok(manager.calls.some(({ sql }) => sql.startsWith("INSERT INTO public.teams")));

  const member = fakePool({ role: "member" });
  await assert.rejects(createTeam(member.pool, auth, organizationId, { name: "Platform" }), OrganizationForbiddenError);
  assert.equal(member.calls.some(({ sql }) => sql.startsWith("INSERT INTO public.teams")), false);
});

test("team membership writes remain parameterized and role-limited", async () => {
  const fake = fakePool({ role: "admin" });
  const added = await addTeamMember(fake.pool, auth, organizationId, teamId, {
    userId: actorId, role: "lead"
  });
  assert.equal(added.role, "lead");
  assert.deepEqual(fake.calls.find(({ sql }) => sql.startsWith("INSERT INTO public.team_memberships")).params.slice(0, 3),
    [organizationId, teamId, actorId]);

  const updated = await updateTeamMemberRole(fake.pool, auth, organizationId, teamId, actorId, { role: "member" });
  assert.equal(updated.role, "member");
});

test("cross-organization team targets fail as not found and roster is restricted", async () => {
  const fk = Object.assign(new Error("foreign key detail"), { code: "23503" });
  const invalid = fakePool({ role: "manager", throwOn: { match: "INSERT INTO public.team_memberships", error: fk } });
  await assert.rejects(addTeamMember(invalid.pool, auth, organizationId, teamId, {
    userId: actorId, role: "member"
  }), OrganizationNotFoundError);

  const manager = fakePool({ role: "manager" });
  assert.equal((await listOrganizationMembers(manager.pool, auth, organizationId)).members.length, 1);
  const regular = fakePool({ role: "member" });
  await assert.rejects(listOrganizationMembers(regular.pool, auth, organizationId), OrganizationForbiddenError);
});
