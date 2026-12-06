import { acceptInvitation, createInvitation, listInvitations, revokeInvitation } from "../invitations/service.js";
import { respondOrganizationResourceError } from "../http/respond-organization-error.js";

function endpoint(operation, { status = 200, project = (value) => value } = {}) {
  return async (request, response) => {
    try {
      response.status(status).json(project(await operation(request)));
    } catch (error) {
      respondOrganizationResourceError(response, error, "Invitation");
    }
  };
}

export function createInvitationsController({ pool }) {
  return {
    listInvitations: endpoint(
      (request) => listInvitations(pool, request.auth, request.params.organizationId, request.query),
      { project: (result) => result }
    ),
    createInvitation: endpoint(
      (request) => createInvitation(pool, request.auth, request.params.organizationId, request.body),
      { status: 201, project: ({ invitation, acceptanceToken }) => ({ invitation, acceptanceToken }) }
    ),
    revokeInvitation: endpoint(
      (request) => revokeInvitation(pool, request.auth, request.params.organizationId, request.params.invitationId),
      { project: (invitation) => ({ invitation }) }
    ),
    acceptInvitation: endpoint(
      (request) => acceptInvitation(pool, request.auth, request.body),
      { project: (result) => result }
    )
  };
}
