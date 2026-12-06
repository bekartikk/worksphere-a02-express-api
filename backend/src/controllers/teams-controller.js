import {
  addTeamMember, createTeam, listTeamMembers, listTeams, removeTeamMember,
  updateTeamMemberRole, updateTeamRecord
} from "../teams/service.js";
import { respondOrganizationResourceError } from "../http/respond-organization-error.js";

function endpoint(operation, { status = 200, project = (value) => value } = {}) {
  return async (request, response) => {
    try {
      const result = await operation(request);
      if (status === 204) { response.status(204).end(); return; }
      response.status(status).json(project(result));
    } catch (error) {
      respondOrganizationResourceError(response, error, "Team");
    }
  };
}

export function createTeamsController({ pool }) {
  return {
    listTeams: endpoint(
      (request) => listTeams(pool, request.auth, request.params.organizationId, request.query),
      { project: (result) => ({ teams: result.items, nextOffset: result.nextOffset }) }
    ),
    createTeam: endpoint(
      (request) => createTeam(pool, request.auth, request.params.organizationId, request.body),
      { status: 201, project: (team) => ({ team }) }
    ),
    updateTeam: endpoint(
      (request) => updateTeamRecord(pool, request.auth, request.params.organizationId,
        request.params.teamId, request.body),
      { project: (team) => ({ team }) }
    ),
    listTeamMembers: endpoint(
      (request) => listTeamMembers(pool, request.auth, request.params.organizationId,
        request.params.teamId, request.query),
      { project: (result) => ({ members: result.items, nextOffset: result.nextOffset }) }
    ),
    addTeamMember: endpoint(
      (request) => addTeamMember(pool, request.auth, request.params.organizationId,
        request.params.teamId, request.body),
      { status: 201, project: (member) => ({ member }) }
    ),
    updateTeamMemberRole: endpoint(
      (request) => updateTeamMemberRole(pool, request.auth, request.params.organizationId,
        request.params.teamId, request.params.userId, request.body),
      { project: (member) => ({ member }) }
    ),
    removeTeamMember: endpoint(
      (request) => removeTeamMember(pool, request.auth, request.params.organizationId,
        request.params.teamId, request.params.userId),
      { status: 204 }
    )
  };
}
