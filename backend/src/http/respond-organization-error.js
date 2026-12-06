import { OrganizationApiError } from "../organizations/errors.js";
import { OrganizationMemberInputError } from "../organizations/members-validation.js";
import { InvitationInputError } from "../invitations/validation.js";
import { TeamInputError } from "../teams/validation.js";
import { InputValidationError } from "../tasks/validation.js";

export function respondOrganizationResourceError(response, error, resourceName = "Organization") {
  if (
    error instanceof InputValidationError ||
    error instanceof InvitationInputError ||
    error instanceof TeamInputError ||
    error instanceof OrganizationMemberInputError
  ) {
    response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Request data is invalid." } });
    return;
  }
  if (error instanceof OrganizationApiError) {
    response.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  response.status(503).json({
    error: { code: "SERVICE_UNAVAILABLE", message: resourceName + " services are temporarily unavailable." }
  });
}
