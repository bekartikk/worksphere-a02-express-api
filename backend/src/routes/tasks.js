import { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { createTasksController } from "../controllers/tasks-controller.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

export function createTasksRouter({ pool, nodeEnv, corsOrigins = [], realtimeBroker } = {}) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const createTaskLimit = createRateLimiter({ limit: 60, windowMs: RATE_LIMIT_WINDOW_MS });
  const createCommentLimit = createRateLimiter({ limit: 60, windowMs: RATE_LIMIT_WINDOW_MS });
  const taskMutationLimit = createRateLimiter({ limit: 120, windowMs: RATE_LIMIT_WINDOW_MS });
  const controller = createTasksController({ pool, realtimeBroker });

  router.use(createStateChangingOriginGuard(corsOrigins));

  router.get("/projects/:projectId/tasks", authenticate, controller.listTasks);
  router.post("/projects/:projectId/tasks", createTaskLimit, authenticate, controller.createTask);
  router.get("/tasks/:taskId", authenticate, controller.getTask);
  router.patch("/tasks/:taskId", taskMutationLimit, authenticate, controller.updateTask);
  router.get("/tasks/:taskId/comments", authenticate, controller.listTaskComments);
  router.post("/tasks/:taskId/comments", createCommentLimit, authenticate, controller.addTaskComment);
  router.get("/tasks/:taskId/activity", authenticate, controller.listTaskActivity);
  return router;
}
