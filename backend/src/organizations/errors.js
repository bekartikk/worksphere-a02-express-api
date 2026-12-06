export class OrganizationApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "OrganizationApiError";
    this.status = status;
    this.code = code;
  }
}

export class OrganizationNotFoundError extends OrganizationApiError {
  constructor() { super(404, "NOT_FOUND", "Resource not found."); this.name = "OrganizationNotFoundError"; }
}

export class OrganizationForbiddenError extends OrganizationApiError {
  constructor() { super(403, "FORBIDDEN", "You do not have permission to perform this action."); this.name = "OrganizationForbiddenError"; }
}

export class OrganizationConflictError extends OrganizationApiError {
  constructor(message = "The requested organization change conflicts with current state.") {
    super(409, "CONFLICT", message);
    this.name = "OrganizationConflictError";
  }
}

export class OrganizationUnavailableError extends OrganizationApiError {
  constructor() { super(503, "SERVICE_UNAVAILABLE", "Organization services are temporarily unavailable."); this.name = "OrganizationUnavailableError"; }
}
