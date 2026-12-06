const INVITATION_COLUMNS = "id, organization_id, email, invited_role, invited_by_user_id, created_at, expires_at, accepted_at, accepted_by_user_id, revoked_at, revoked_by_user_id";

export async function insertInvitation(client, { organizationId, email, role, tokenDigest, actorId }) {
  return client.query(
    "INSERT INTO public.organization_invitations " +
      "(organization_id, email, invited_role, token_digest, invited_by_user_id, expires_at) " +
      "VALUES ($1, $2, $3::public.membership_role, $4, $5, pg_catalog.statement_timestamp() + INTERVAL '7 days') " +
      "RETURNING " + INVITATION_COLUMNS,
    [organizationId, email, role, tokenDigest, actorId]
  );
}

export async function queryInvitations(client, { organizationId, limit, offset, status }) {
  const statusExpression = "CASE WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= pg_catalog.statement_timestamp() THEN 'expired' ELSE 'pending' END";
  return client.query(
    "SELECT " + INVITATION_COLUMNS + ", " + statusExpression + " AS status " +
      "FROM public.organization_invitations WHERE organization_id = $1 " +
      "AND ($2::text IS NULL OR " + statusExpression + " = $2) " +
      "ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4",
    [organizationId, status, limit + 1, offset]
  );
}

export async function findInvitationForRevocation(client, organizationId, invitationId) {
  return client.query(
    "SELECT id, organization_id, invited_role, accepted_at, revoked_at, expires_at " +
      "FROM public.organization_invitations WHERE organization_id = $1 AND id = $2 FOR UPDATE",
    [organizationId, invitationId]
  );
}

export async function markInvitationRevoked(client, organizationId, invitationId, actorId) {
  return client.query(
    "UPDATE public.organization_invitations " +
      "SET revoked_at = pg_catalog.statement_timestamp(), revoked_by_user_id = $3 " +
      "WHERE organization_id = $1 AND id = $2 " +
      "AND accepted_at IS NULL AND revoked_at IS NULL " +
      "RETURNING " + INVITATION_COLUMNS,
    [organizationId, invitationId, actorId]
  );
}

export async function acceptInvitationByDigest(client, tokenDigest) {
  return client.query(
    "SELECT outcome, organization_id, invited_role, joined_at " +
      "FROM worksphere_auth.accept_organization_invitation($1)",
    [tokenDigest]
  );
}
