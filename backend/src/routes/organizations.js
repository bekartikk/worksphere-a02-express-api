import { Router } from "express";
import { createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { sessionCookieName } from "../auth/sessions.js";
import { createOrganizationsController } from "../controllers/organizations-controller.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

export function createOrganizationHandlers({ pool, nodeEnv }) {
  const controller = createOrganizationsController({ pool });
  return {
    authentication: createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) }),
    list: controller.list,
    create: controller.create
  };
}

export function createOrganizationRouter(options) {
  const router = Router();
  const handlers = createOrganizationHandlers(options);
  const createOrganizationLimit = createRateLimiter({ limit: 30, windowMs: RATE_LIMIT_WINDOW_MS });
  router.use(createStateChangingOriginGuard(options?.corsOrigins ?? []));
  router.get("/", handlers.authentication, handlers.list);
  router.post("/", createOrganizationLimit, handlers.authentication, handlers.create);
  return router;
}
