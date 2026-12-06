export async function selectTeams(client, organizationId, { limit, offset }) {
  return client.query(
    "SELECT id, organization_id, name, description, created_by_user_id, created_at, updated_at " +
      "FROM public.teams WHERE organization_id = $1 " +
      "ORDER BY name, id LIMIT $2 OFFSET $3",
    [organizationId, limit + 1, offset]
  );
}

export async function insertTeam(client, organizationId, actorId, values) {
  return client.query(
    "INSERT INTO public.teams (organization_id, name, description, created_by_user_id) " +
      "VALUES ($1, $2, $3, $4) " +
      "RETURNING id, organization_id, name, description, created_by_user_id, created_at, updated_at",
    [organizationId, values.name, values.description, actorId]
  );
}

export async function updateTeam(client, organizationId, teamId, fields) {
  const values = [organizationId, teamId];
  const assignments = [];
  const columns = { name: "name", description: "description" };
  for (const [field, value] of Object.entries(fields)) {
    const column = columns[field];
    if (!column) throw new TypeError("Unmapped team field.");
    values.push(value);
    assignments.push(column + " = $" + values.length);
  }
  return client.query(
    "UPDATE public.teams SET " + assignments.join(", ") +
      " WHERE organization_id = $1 AND id = $2 " +
      "RETURNING id, organization_id, name, description, created_by_user_id, created_at, updated_at",
    values
  );
}

export async function findTeam(client, organizationId, teamId) {
  return client.query("SELECT id FROM public.teams WHERE organization_id = $1 AND id = $2", [organizationId, teamId]);
}

export async function selectTeamMembers(client, organizationId, teamId, { limit, offset }) {
  return client.query(
    "SELECT organization_id, team_id, user_id, team_role, added_by_user_id, joined_at " +
      "FROM public.team_memberships WHERE organization_id = $1 AND team_id = $2 " +
      "ORDER BY joined_at, user_id LIMIT $3 OFFSET $4",
    [organizationId, teamId, limit + 1, offset]
  );
}

export async function insertTeamMember(client, organizationId, teamId, actorId, member) {
  return client.query(
    "INSERT INTO public.team_memberships (organization_id, team_id, user_id, team_role, added_by_user_id) " +
      "VALUES ($1, $2, $3, $4, $5) " +
      "RETURNING organization_id, team_id, user_id, team_role, added_by_user_id, joined_at",
    [organizationId, teamId, member.userId, member.role, actorId]
  );
}

export async function updateTeamMember(client, organizationId, teamId, userId, role) {
  return client.query(
    "UPDATE public.team_memberships SET team_role = $4 " +
      "WHERE organization_id = $1 AND team_id = $2 AND user_id = $3 " +
      "RETURNING organization_id, team_id, user_id, team_role, added_by_user_id, joined_at",
    [organizationId, teamId, userId, role]
  );
}

export async function deleteTeamMember(client, organizationId, teamId, userId) {
  return client.query(
    "DELETE FROM public.team_memberships WHERE organization_id = $1 AND team_id = $2 AND user_id = $3 RETURNING user_id",
    [organizationId, teamId, userId]
  );
}
