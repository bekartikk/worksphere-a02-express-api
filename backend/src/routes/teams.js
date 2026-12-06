import { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { createTeamsController } from "../controllers/teams-controller.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

export function createTeamsRouter({ pool, nodeEnv, corsOrigins = [] }) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const createTeamLimit = createRateLimiter({ limit: 30, windowMs: RATE_LIMIT_WINDOW_MS });
  const addTeamMemberLimit = createRateLimiter({ limit: 60, windowMs: RATE_LIMIT_WINDOW_MS });
  const teamMutationLimit = createRateLimiter({ limit: 120, windowMs: RATE_LIMIT_WINDOW_MS });
  const controller = createTeamsController({ pool });

  router.use(createStateChangingOriginGuard(corsOrigins));
  router.get("/", authenticate, controller.listTeams);
  router.post("/", createTeamLimit, authenticate, controller.createTeam);
  router.patch("/:teamId", teamMutationLimit, authenticate, controller.updateTeam);
  router.get("/:teamId/members", authenticate, controller.listTeamMembers);
  router.post("/:teamId/members", addTeamMemberLimit, authenticate, controller.addTeamMember);
  router.patch("/:teamId/members/:userId", teamMutationLimit, authenticate, controller.updateTeamMemberRole);
  router.delete("/:teamId/members/:userId", teamMutationLimit, authenticate, controller.removeTeamMember);
  return router;
}
