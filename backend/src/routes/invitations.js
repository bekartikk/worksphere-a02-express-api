import { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createOriginGuard, createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { createInvitationsController } from "../controllers/invitations-controller.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

export function createOrganizationInvitationRouter({ pool, nodeEnv, corsOrigins = [] }) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const createInvitationLimit = createRateLimiter({ limit: 30, windowMs: RATE_LIMIT_WINDOW_MS });
  const revokeInvitationLimit = createRateLimiter({ limit: 60, windowMs: RATE_LIMIT_WINDOW_MS });
  const controller = createInvitationsController({ pool });

  router.use(createStateChangingOriginGuard(corsOrigins));
  router.get("/", authenticate, controller.listInvitations);
  router.post("/", createInvitationLimit, authenticate, controller.createInvitation);
  router.post("/:invitationId/revoke", revokeInvitationLimit, authenticate, controller.revokeInvitation);
  return router;
}

export function createInvitationAcceptanceRouter({ pool, nodeEnv, corsOrigins = [] }) {
  const router = Router();
  const originGuard = createOriginGuard(corsOrigins);
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const acceptClientLimit = createRateLimiter({ limit: 10, windowMs: RATE_LIMIT_WINDOW_MS });
  const acceptUserLimit = createRateLimiter({
    limit: 10,
    windowMs: RATE_LIMIT_WINDOW_MS,
    keyGenerator: (request) => request.auth?.userId ? `accept-user:${request.auth.userId}` : undefined
  });
  const controller = createInvitationsController({ pool });

  router.post("/accept", originGuard, acceptClientLimit, authenticate, acceptUserLimit,
    controller.acceptInvitation);
  return router;
}
