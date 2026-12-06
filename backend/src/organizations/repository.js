export async function selectManageableOrganizationMembers(client, organizationId, { limit, offset }) {
  return client.query(
    "SELECT user_id, full_name, membership_role, joined_at " +
      "FROM worksphere_auth.list_manageable_organization_members($1) " +
      "ORDER BY joined_at, user_id LIMIT $2 OFFSET $3",
    [organizationId, limit + 1, offset]
  );
}

export async function insertOrganization(client, { name, slug }) {
  return client.query(
    "SELECT outcome, organization_id, name, slug, role, created_at " +
      "FROM worksphere_auth.create_organization($1, $2)",
    [name, slug]
  );
}

export async function updateOrganizationMemberRoleRecord(client, organizationId, userId, role) {
  return client.query(
    "SELECT outcome, organization_id, user_id, role, joined_at " +
      "FROM worksphere_auth.update_organization_member_role($1, $2, $3::public.membership_role)",
    [organizationId, userId, role]
  );
}

export async function deleteOrganizationMemberRecord(client, organizationId, userId) {
  return client.query(
    "SELECT outcome, organization_id, user_id " +
      "FROM worksphere_auth.remove_organization_member($1, $2)",
    [organizationId, userId]
  );
}
