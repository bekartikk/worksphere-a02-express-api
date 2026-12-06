import {
  withOrganizationContext,
  loadCurrentOrganizationMembership,
  canManageTeams,
  canManageInvitations
} from "./authorization.js";
import {
  OrganizationConflictError,
  OrganizationForbiddenError,
  OrganizationNotFoundError,
  OrganizationUnavailableError
} from "./errors.js";
import {
  deleteOrganizationMemberRecord,
  selectManageableOrganizationMembers,
  updateOrganizationMemberRoleRecord
} from "./repository.js";
import {
  parseMemberRolePatch,
  parseMemberUserId,
  parseOrganizationMemberListQuery
} from "./members-validation.js";

export async function listOrganizationMembers(pool, auth, organizationId, query = {}) {
  const options = parseOrganizationMemberListQuery(query);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    const membership = await loadCurrentOrganizationMembership(client, organizationId);
    if (!canManageTeams(membership.role)) throw new OrganizationForbiddenError();
    const result = await selectManageableOrganizationMembers(client, organizationId, options);
    const hasMore = result.rows.length > options.limit;
    return {
      members: result.rows.slice(0, options.limit).map((row) => ({
        id: row.user_id, fullName: row.full_name, role: row.membership_role, joinedAt: row.joined_at
      })),
      nextOffset: hasMore ? options.offset + options.limit : null
    };
  });
}

export async function updateOrganizationMemberRole(pool, auth, organizationId, userId, input) {
  const targetUserId = parseMemberUserId(userId);
  const { role } = parseMemberRolePatch(input);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    const membership = await loadCurrentOrganizationMembership(client, organizationId);
    if (!canManageInvitations(membership.role, role)) throw new OrganizationForbiddenError();
    const result = await updateOrganizationMemberRoleRecord(client, organizationId, targetUserId, role);
    const row = result.rows[0];
    if (!row) throw new OrganizationUnavailableError();
    if (row.outcome === "forbidden") throw new OrganizationForbiddenError();
    if (row.outcome === "not_found") throw new OrganizationNotFoundError();
    if (row.outcome === "last_owner_protected") {
      throw new OrganizationConflictError("Cannot demote the last organization owner.");
    }
    if (row.outcome !== "updated") throw new OrganizationUnavailableError();
    return { id: row.user_id, role: row.role, joinedAt: row.joined_at };
  });
}

export async function removeOrganizationMember(pool, auth, organizationId, userId) {
  const targetUserId = parseMemberUserId(userId);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    const membership = await loadCurrentOrganizationMembership(client, organizationId);
    if (membership.actorId !== targetUserId &&
        membership.role !== "owner" &&
        membership.role !== "admin") {
      throw new OrganizationForbiddenError();
    }
    const result = await deleteOrganizationMemberRecord(client, organizationId, targetUserId);
    const row = result.rows[0];
    if (!row) throw new OrganizationUnavailableError();
    if (row.outcome === "forbidden") throw new OrganizationForbiddenError();
    if (row.outcome === "not_found") throw new OrganizationNotFoundError();
    if (row.outcome === "last_owner_protected") {
      throw new OrganizationConflictError("Cannot remove the last organization owner.");
    }
    if (row.outcome !== "removed") throw new OrganizationUnavailableError();
    return { organizationId: row.organization_id, userId: row.user_id };
  });
}
