export function createJsonErrorHandler(logLabel) {
  return function handleExpressError(error, _request, response, _next) {
    if (error?.type === "entity.parse.failed") {
      response.status(400).json({
        error: { code: "INVALID_REQUEST", message: "Request body must be valid JSON." }
      });
      return;
    }
    if (error?.type === "entity.too.large" || error?.status === 413) {
      response.status(413).json({
        error: { code: "REQUEST_TOO_LARGE", message: "Request body is too large" }
      });
      return;
    }
    // Never log parser errors, request bodies, or credentials.
    console.error(logLabel);
    response.status(500).json({
      error: { code: "INTERNAL_SERVER_ERROR", message: "An unexpected error occurred" }
    });
  };
}
