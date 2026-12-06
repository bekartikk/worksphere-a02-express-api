import { withOrganizationContext, loadCurrentOrganizationMembership, canManageTeams } from "../organizations/authorization.js";
import {
  OrganizationApiError, OrganizationConflictError, OrganizationForbiddenError, OrganizationNotFoundError
} from "../organizations/errors.js";
import {
  findTeam, insertTeam, insertTeamMember, selectTeamMembers, selectTeams, updateTeam,
  updateTeamMember, deleteTeamMember
} from "./repository.js";
import {
  parseTeamId, parseTeamInput, parseTeamListQuery, parseTeamMemberInput, parseTeamPatch, parseTeamRolePatch
} from "./validation.js";

export class TeamForbiddenError extends OrganizationForbiddenError {
  constructor() { super(); this.name = "TeamForbiddenError"; }
}

function toTeam(row) {
  return {
    id: row.id, organizationId: row.organization_id, name: row.name,
    description: row.description, createdByUserId: row.created_by_user_id,
    createdAt: row.created_at, updatedAt: row.updated_at
  };
}

function toMember(row) {
  return {
    organizationId: row.organization_id, teamId: row.team_id, userId: row.user_id,
    role: row.team_role, addedByUserId: row.added_by_user_id, joinedAt: row.joined_at
  };
}

async function requireTeamManager(client, organizationId) {
  const membership = await loadCurrentOrganizationMembership(client, organizationId);
  if (!canManageTeams(membership.role)) throw new TeamForbiddenError();
  return membership;
}

function paged(result, options, mapper) {
  const hasMore = result.rows.length > options.limit;
  return { items: result.rows.slice(0, options.limit).map(mapper), nextOffset: hasMore ? options.offset + options.limit : null };
}

export async function listTeams(pool, auth, organizationId, query = {}) {
  const options = parseTeamListQuery(query);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    await loadCurrentOrganizationMembership(client, organizationId);
    return paged(await selectTeams(client, organizationId, options), options, toTeam);
  });
}

export async function createTeam(pool, auth, organizationId, input) {
  const values = parseTeamInput(input);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    const membership = await requireTeamManager(client, organizationId);
    return toTeam((await insertTeam(client, organizationId, membership.actorId, values)).rows[0]);
  });
}

export async function updateTeamRecord(pool, auth, organizationId, teamId, input) {
  const id = parseTeamId(teamId);
  const fields = parseTeamPatch(input);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    await requireTeamManager(client, organizationId);
    const found = await findTeam(client, organizationId, id);
    if (!found.rowCount) throw new OrganizationNotFoundError();
    const result = await updateTeam(client, organizationId, id, fields);
    if (!result.rows[0]) throw new OrganizationNotFoundError();
    return toTeam(result.rows[0]);
  });
}

export async function listTeamMembers(pool, auth, organizationId, teamId, query = {}) {
  const id = parseTeamId(teamId);
  const options = parseTeamListQuery(query);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    await loadCurrentOrganizationMembership(client, organizationId);
    const found = await findTeam(client, organizationId, id);
    if (!found.rowCount) throw new OrganizationNotFoundError();
    return paged(await selectTeamMembers(client, organizationId, id, options), options, toMember);
  });
}

export async function addTeamMember(pool, auth, organizationId, teamId, input) {
  const id = parseTeamId(teamId);
  const member = parseTeamMemberInput(input);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    const actor = await requireTeamManager(client, organizationId);
    if (!(await findTeam(client, organizationId, id)).rowCount) throw new OrganizationNotFoundError();
    try {
      const result = await insertTeamMember(client, organizationId, id, actor.actorId, member);
      return toMember(result.rows[0]);
    } catch (error) {
      if (error instanceof OrganizationApiError) throw error;
      if (error?.code === "23503") throw new OrganizationNotFoundError();
      if (error?.code === "23505") throw new OrganizationConflictError();
      throw error;
    }
  });
}

export async function updateTeamMemberRole(pool, auth, organizationId, teamId, userId, input) {
  const id = parseTeamId(teamId);
  const memberId = parseTeamId(userId);
  const { role } = parseTeamRolePatch(input);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    await requireTeamManager(client, organizationId);
    if (!(await findTeam(client, organizationId, id)).rowCount) throw new OrganizationNotFoundError();
    const result = await updateTeamMember(client, organizationId, id, memberId, role);
    if (!result.rows[0]) throw new OrganizationNotFoundError();
    return toMember(result.rows[0]);
  });
}

export async function removeTeamMember(pool, auth, organizationId, teamId, userId) {
  const id = parseTeamId(teamId);
  const memberId = parseTeamId(userId);
  return withOrganizationContext(pool, auth, organizationId, async (client) => {
    await requireTeamManager(client, organizationId);
    if (!(await findTeam(client, organizationId, id)).rowCount) throw new OrganizationNotFoundError();
    const result = await deleteTeamMember(client, organizationId, id, memberId);
    if (!result.rowCount) throw new OrganizationNotFoundError();
  });
}
