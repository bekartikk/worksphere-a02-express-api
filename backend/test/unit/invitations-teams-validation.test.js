import test from "node:test";
import assert from "node:assert/strict";
import * as invitationValidation from "../../src/invitations/validation.js";
import * as teamValidation from "../../src/teams/validation.js";
import * as memberValidation from "../../src/organizations/members-validation.js";

test("invitation input normalizes email and accepts only organization membership roles", () => {
  assert.deepEqual(invitationValidation.parseCreateInvitation({ email: "  Person@Example.Test ", role: "member" }), {
    email: "person@example.test", role: "member"
  });
  assert.throws(() => invitationValidation.parseCreateInvitation({ email: "person@example.test", role: "platform_admin" }), invitationValidation.InvitationInputError);
  assert.throws(() => invitationValidation.parseCreateInvitation({ email: "person@example.test", role: "owner", organizationId: "forged" }), invitationValidation.InvitationInputError);
});

test("invitation acceptance accepts only a 32-byte base64url bearer token", () => {
  const token = Buffer.alloc(32, 7).toString("base64url");
  assert.deepEqual(invitationValidation.parseAcceptInvitation({ token }), { token });
  for (const invalid of ["short", token + "=", "x".repeat(44), "Bearer " + token]) {
    assert.throws(() => invitationValidation.parseAcceptInvitation({ token: invalid }), invitationValidation.InvitationInputError);
  }
});

test("team inputs reject unknown fields and restrict team roles to lead/member", () => {
  assert.deepEqual(teamValidation.parseTeamInput({ name: "  Platform ", description: "Core group" }), {
    name: "Platform", description: "Core group"
  });
  assert.deepEqual(teamValidation.parseTeamMemberInput({ userId: "f7052c31-21b3-4de5-9f5c-2d12e7a4db21", role: "lead" }), {
    userId: "f7052c31-21b3-4de5-9f5c-2d12e7a4db21", role: "lead"
  });
  assert.throws(() => teamValidation.parseTeamMemberInput({ userId: "f7052c31-21b3-4de5-9f5c-2d12e7a4db21", role: "owner" }), teamValidation.TeamInputError);
  assert.throws(() => teamValidation.parseTeamPatch({ name: "Platform", organizationId: "forged" }), teamValidation.TeamInputError);
});

test("organization roster pagination is bounded and rejects unknown query fields", () => {
  assert.deepEqual(memberValidation.parseOrganizationMemberListQuery({ limit: "25", offset: "50" }), { limit: 25, offset: 50 });
  assert.throws(() => memberValidation.parseOrganizationMemberListQuery({ limit: "101" }), memberValidation.OrganizationMemberInputError);
  assert.throws(() => memberValidation.parseOrganizationMemberListQuery({ role: "owner" }), memberValidation.OrganizationMemberInputError);
});