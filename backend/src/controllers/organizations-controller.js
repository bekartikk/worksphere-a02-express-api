import { createOrganization, discoverOrganizations, OrganizationDiscoveryUnavailableError } from "../organizations/discovery.js";
import { listOrganizationMembers, removeOrganizationMember, updateOrganizationMemberRole } from "../organizations/members.js";
import { respondOrganizationResourceError } from "../http/respond-organization-error.js";

export function createOrganizationsController({ pool }) {
  return {
    async list(request, response) {
      try {
        const organizations = await discoverOrganizations(pool, request.auth.sessionTokenHash);
        response.status(200).json({ organizations });
      } catch (error) {
        if (error instanceof OrganizationDiscoveryUnavailableError) {
          response.status(503).json({
            error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" }
          });
          return;
        }
        response.status(500).json({
          error: { code: "INTERNAL_SERVER_ERROR", message: "An unexpected error occurred" }
        });
      }
    },
    async create(request, response) {
      try {
        const organization = await createOrganization(pool, request.auth.sessionTokenHash, request.body);
        response.status(201).json({ organization });
      } catch (error) {
        respondOrganizationResourceError(response, error, "Organization");
      }
    },
    async listMembers(request, response) {
      try {
        response.status(200).json(await listOrganizationMembers(pool, request.auth,
          request.params.organizationId, request.query));
      } catch (error) {
        respondOrganizationResourceError(response, error, "Organization");
      }
    },
    async updateMemberRole(request, response) {
      try {
        const member = await updateOrganizationMemberRole(
          pool,
          request.auth,
          request.params.organizationId,
          request.params.userId,
          request.body
        );
        response.status(200).json({ member });
      } catch (error) {
        respondOrganizationResourceError(response, error, "Organization");
      }
    },
    async removeMember(request, response) {
      try {
        await removeOrganizationMember(pool, request.auth, request.params.organizationId, request.params.userId);
        response.status(204).end();
      } catch (error) {
        respondOrganizationResourceError(response, error, "Organization");
      }
    }
  };
}
