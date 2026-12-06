import { Router } from "express";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { sessionCookieName } from "../auth/sessions.js";
import { createPlatformAdminMiddleware } from "../middleware/require-platform-admin.js";

export function createPlatformRouter({ pool, nodeEnv }) {
  const router = Router();
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const requirePlatformAdmin = createPlatformAdminMiddleware({ pool });

  router.get("/me", authenticate, requirePlatformAdmin, function platformStatus(_request, response) {
    response.status(200).json({ platformAdmin: true });
  });

  return router;
}
