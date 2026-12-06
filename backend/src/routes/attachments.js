import { Router } from "express";
import { createStateChangingOriginGuard } from "../auth/request-security.js";
import { sessionCookieName } from "../auth/sessions.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { createAttachmentsController } from "../controllers/attachments-controller.js";
import { createAttachmentService } from "../attachments/service.js";
import { createAttachmentUploadRateLimiter } from "../attachments/rate-limit.js";

export function createAttachmentsRouter({ pool, nodeEnv, corsOrigins = [], storage, scanner, logger } = {}) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const uploadLimit = createAttachmentUploadRateLimiter({ pool, logger });
  const controller = createAttachmentsController({ service: createAttachmentService({ pool, storage, scanner, logger }) });

  router.use(createStateChangingOriginGuard(corsOrigins));
  router.get("/projects/:projectId/attachments", authenticate, controller.listProject);
  router.post("/projects/:projectId/attachments", authenticate, uploadLimit, controller.uploadProject);
  router.get("/tasks/:taskId/attachments", authenticate, controller.listTask);
  router.post("/tasks/:taskId/attachments", authenticate, uploadLimit, controller.uploadTask);
  router.get("/attachments/:attachmentId/content", authenticate, controller.download);
  router.get("/attachments/:attachmentId", authenticate, controller.getMetadata);
  router.delete("/attachments/:attachmentId", authenticate, controller.deleteAttachment);
  return router;
}
