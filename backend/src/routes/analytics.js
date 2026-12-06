import { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { loadCurrentOrganizationMembership, withOrganizationContext } from "../organizations/authorization.js";
import { OrganizationApiError } from "../organizations/errors.js";
import { InputValidationError } from "../tasks/validation.js";
import { AnalyticsGatewayError } from "../analytics/client.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

function respondError(response, error) {
  if (error instanceof InputValidationError) {
    response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Request data is invalid." } });
    return;
  }
  if (error instanceof OrganizationApiError) {
    response.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof AnalyticsGatewayError) {
    response.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  response.status(503).json({
    error: { code: "ANALYTICS_UNAVAILABLE", message: "Analytics service is temporarily unavailable." }
  });
}

export function createAnalyticsRouter({
  pool,
  nodeEnv,
  corsOrigins = [],
  analyticsClient
}) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const analyticsReadLimit = createRateLimiter({ limit: 120, windowMs: RATE_LIMIT_WINDOW_MS });

  router.use(createStateChangingOriginGuard(corsOrigins));

  for (const reportType of ["overview", "projects", "workloads", "throughput"]) {
    router.get(`/${reportType}`, analyticsReadLimit, authenticate, async (request, response) => {
      try {
        if (!analyticsClient) {
          throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is not configured.");
        }
        const membership = await withOrganizationContext(
          pool,
          request.auth,
          request.params.organizationId,
          (client) => loadCurrentOrganizationMembership(client, request.params.organizationId)
        );
        const report = await analyticsClient.fetchReport({
          reportType,
          actorUserId: membership.actorId,
          sessionTokenHash: request.auth.sessionTokenHash,
          organizationId: request.params.organizationId,
          role: membership.role,
          query: request.query,
          headerOrganizationId: request.headers["x-organization-id"],
          headerSessionTokenHash: request.headers["x-session-token-hash"]
        });
        response.status(200).json(report);
      } catch (error) {
        respondError(response, error);
      }
    });
  }

  return router;
}
