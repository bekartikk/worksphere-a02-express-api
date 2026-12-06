import { createHash, randomBytes } from "node:crypto";
import { withAuthenticatedSessionContext } from "../db/session-context.js";
import { withOrganizationContext, loadCurrentOrganizationMembership, canManageInvitations, canViewInvitations } from "../organizations/authorization.js";
import {
  OrganizationConflictError, OrganizationForbiddenError, OrganizationNotFoundError, OrganizationUnavailableError
} from "../organizations/errors.js";
import {
  acceptInvitationByDigest, findInvitationForRevocation, insertInvitation, markInvitationRevoked, queryInvitations
} from "./repository.js";
import { parseAcceptInvitation, parseCreateInvitation, parseInvitationId, parseInvitationListQuery } from "./validation.js";

function iso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid invitation timestamp.");
  return date.toISOString();
}

function toInvitation(row) {
  return {
    id: row.id, organizationId: row.organization_id, email: row.email, role: row.invited_role,
    invitedByUserId: row.invited_by_user_id, status: row.status ??
      (row.accepted_at ? "accepted" : row.revoked_at ? "revoked" :
        new Date(row.expires_at).getTime() <= Date.now() ? "expired" : "pending"),
    createdAt: iso(row.created_at), expiresAt: iso(row.expires_at),
    acceptedAt: row.accepted_at ? iso(row.accepted_at) : null,
    acceptedByUserId: row.accepted_by_user_id ?? null,
    revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
    revokedByUserId: row.revoked_by_user_id ?? null
  };
}

export async function createInvitation(pool, auth, organizationId, input) {
  const values = parseCreateInvitation(input);
  const rawToken = randomBytes(32).toString("base64url");
  const tokenDigest = createHash("sha256").update(rawToken, "utf8").digest();
  const invitation = await withOrganizationContext(pool, auth, organizationId, async (client) => {
    const membership = await loadCurrentOrganizationMembership(client, organizationId);
    if (!canManageInvitations(membership.role, values.role)) throw new OrganizationForbiddenError();
    const result = await insertInvitation(client, {
      organizationId, email: values.email, role: values.role, tokenDigest, actorId: membership.actorId
    });
    return toInvitation(result.rows[0]);
  });
  return { invitation, acceptanceToken: rawToken };
}

export async function listInvitations(pool, auth, organizationId, query) {
  const options = parseInvitationListQuery(query);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    const membership = await loadCurrentOrganizationMembership(client, organizationId);
    if (!canViewInvitations(membership.role)) throw new OrganizationForbiddenError();
    const result = await queryInvitations(client, { organizationId, ...options });
    const hasMore = result.rows.length > options.limit;
    return {
      invitations: result.rows.slice(0, options.limit).map(toInvitation),
      nextOffset: hasMore ? options.offset + options.limit : null
    };
  });
}

export async function revokeInvitation(pool, auth, organizationId, invitationId) {
  const id = parseInvitationId(invitationId);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    const membership = await loadCurrentOrganizationMembership(client, organizationId);
    const found = await findInvitationForRevocation(client, organizationId, id);
    const invitation = found.rows[0];
    if (!invitation || !canManageInvitations(membership.role, invitation.invited_role)) throw new OrganizationNotFoundError();
    if (invitation.accepted_at || invitation.revoked_at) throw new OrganizationConflictError();
    const result = await markInvitationRevoked(client, organizationId, id, membership.actorId);
    if (!result.rows[0]) throw new OrganizationNotFoundError();
    return toInvitation({ ...result.rows[0], status: "revoked" });
  });
}

export async function acceptInvitation(pool, auth, input) {
  const { token } = parseAcceptInvitation(input);
  const tokenDigest = createHash("sha256").update(token, "utf8").digest();
  try {
    return await withAuthenticatedSessionContext(pool, auth?.sessionTokenHash, async (client) => {
      const result = await acceptInvitationByDigest(client, tokenDigest);
      const row = result.rows[0];
      if (!row || row.outcome === "unavailable") throw new OrganizationNotFoundError();
      if (row.outcome === "already_member") throw new OrganizationConflictError("The invitation cannot be accepted for this account.");
      if (row.outcome !== "accepted") throw new OrganizationNotFoundError();
      return { membership: {
        organizationId: row.organization_id, role: row.invited_role, joinedAt: iso(row.joined_at)
      } };
    });
  } catch (error) {
    if (error instanceof OrganizationNotFoundError || error instanceof OrganizationConflictError) throw error;
    throw new OrganizationUnavailableError();
  }
}
