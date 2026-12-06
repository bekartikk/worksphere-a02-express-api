import { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { createOrganizationsController } from "../controllers/organizations-controller.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

export function createOrganizationMembersRouter({ pool, nodeEnv, corsOrigins = [] }) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const memberMutationLimit = createRateLimiter({ limit: 60, windowMs: RATE_LIMIT_WINDOW_MS });
  const controller = createOrganizationsController({ pool });
  router.use(createStateChangingOriginGuard(corsOrigins));
  router.get("/", authenticate, controller.listMembers);
  router.patch("/:userId", memberMutationLimit, authenticate, controller.updateMemberRole);
  router.delete("/:userId", memberMutationLimit, authenticate, controller.removeMember);
  return router;
}
