import { TenantAccessError, withTenantContext } from "../db/tenant-context.js";
import { InputValidationError, parseOrganizationId } from "../tasks/validation.js";
import {
  OrganizationApiError, OrganizationConflictError, OrganizationNotFoundError, OrganizationUnavailableError
} from "./errors.js";

const ORGANIZATION_ROLES = new Set(["owner", "admin", "manager", "member"]);

export async function withOrganizationContext(pool, auth, organizationId, callback) {
  try {
    return await withTenantContext(pool, {
      sessionTokenHash: auth?.sessionTokenHash,
      organizationId: parseOrganizationId(organizationId)
    }, callback);
  } catch (error) {
    if (error instanceof OrganizationApiError || error instanceof InputValidationError) throw error;
    if (error instanceof TenantAccessError) throw new OrganizationNotFoundError();
    if (error?.code === "23505") throw new OrganizationConflictError();
    if (error?.code === "23503") throw new OrganizationNotFoundError();
    throw new OrganizationUnavailableError();
  }
}

export async function loadCurrentOrganizationMembership(client, organizationId) {
  const result = await client.query("SELECT membership.role::text AS role, membership.user_id AS actor_id FROM public.organization_memberships AS membership WHERE membership.organization_id = $1 AND membership.user_id = worksphere_auth.current_actor_id() LIMIT 1", [organizationId]);
  const membership = result.rows[0];
  if (!membership || !ORGANIZATION_ROLES.has(membership.role)) throw new OrganizationNotFoundError();
  return { role: membership.role, actorId: membership.actor_id };
}

export function canManageTeams(role) {
  return role === "owner" || role === "admin" || role === "manager";
}

export function canManageInvitations(role, invitedRole) {
  return role === "owner" ||
    (role === "admin" && (invitedRole === "manager" || invitedRole === "member"));
}

export function canViewInvitations(role) {
  return role === "owner" || role === "admin";
}
