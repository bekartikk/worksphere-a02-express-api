import { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { createProjectsController } from "../controllers/projects-controller.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

export function createProjectsRouter({ pool, nodeEnv, corsOrigins = [] }) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const createProjectLimit = createRateLimiter({ limit: 30, windowMs: RATE_LIMIT_WINDOW_MS });
  const createMilestoneLimit = createRateLimiter({ limit: 60, windowMs: RATE_LIMIT_WINDOW_MS });
  const projectMutationLimit = createRateLimiter({ limit: 120, windowMs: RATE_LIMIT_WINDOW_MS });
  const controller = createProjectsController({ pool });

  router.use(createStateChangingOriginGuard(corsOrigins));

  router.get("/", authenticate, controller.listProjects);
  router.post("/", createProjectLimit, authenticate, controller.createProject);
  router.get("/:projectId", authenticate, controller.getProject);
  router.patch("/:projectId", projectMutationLimit, authenticate, controller.updateProject);
  router.get("/:projectId/milestones", authenticate, controller.listMilestones);
  router.post("/:projectId/milestones", createMilestoneLimit, authenticate, controller.createMilestone);
  router.patch("/:projectId/milestones/:milestoneId", projectMutationLimit, authenticate, controller.updateMilestone);
  return router;
}
