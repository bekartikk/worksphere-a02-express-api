export class AttachmentApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "AttachmentApiError";
    this.status = status;
    this.code = code;
  }
}

export class AttachmentNotFoundError extends AttachmentApiError {
  constructor() { super(404, "NOT_FOUND", "Resource not found."); this.name = "AttachmentNotFoundError"; }
}

export class AttachmentForbiddenError extends AttachmentApiError {
  constructor() { super(403, "FORBIDDEN", "You do not have permission to perform this action."); this.name = "AttachmentForbiddenError"; }
}

export class AttachmentConflictError extends AttachmentApiError {
  constructor() { super(409, "ATTACHMENT_CONFLICT", "The attachment request conflicts with an existing resource."); this.name = "AttachmentConflictError"; }
}

export class AttachmentUnavailableError extends AttachmentApiError {
  constructor(code = "SERVICE_UNAVAILABLE", message = "Attachment service is temporarily unavailable.") {
    super(503, code, message);
    this.name = "AttachmentUnavailableError";
  }
}

export function mapAttachmentDatabaseError(error) {
  if (error instanceof AttachmentApiError) return error;
  if (error?.code === "42501" || error?.code === "P0002" || error?.code === "23503") return new AttachmentNotFoundError();
  if (error?.code === "23505") return new AttachmentConflictError();
  if (error?.code === "54000") return new AttachmentApiError(409, "ATTACHMENT_QUOTA_EXCEEDED", "Organization attachment quota exceeded.");
  if (error?.code === "22023") return new AttachmentApiError(400, "INVALID_REQUEST", "Request data is invalid.");
  return new AttachmentUnavailableError();
}
