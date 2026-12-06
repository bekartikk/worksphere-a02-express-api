import { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { loadCurrentOrganizationMembership, withOrganizationContext } from "../organizations/authorization.js";
import { InputValidationError, parseOrganizationId } from "../tasks/validation.js";
import { formatSseFrame } from "../realtime/broker.js";
import { respondOrganizationResourceError } from "./respond-organization-error.js";

export function createEventsRouter({
  pool,
  nodeEnv,
  corsOrigins = [],
  realtimeBroker,
  heartbeatMs = 25_000
}) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });

  router.use(createStateChangingOriginGuard(corsOrigins));

  router.get("/stream", authenticate, async (request, response) => {
    let organizationId;
    try {
      organizationId = parseOrganizationId(request.params.organizationId);
      const clientQueryOrg = request.query?.organization_id ?? request.query?.organizationId;
      const clientHeaderOrg = request.headers["x-organization-id"];
      for (const supplied of [clientQueryOrg, clientHeaderOrg]) {
        if (supplied !== undefined && String(supplied).trim().toLowerCase() !== organizationId) {
          response.status(403).json({
            error: { code: "CROSS_TENANT_FORBIDDEN", message: "Cross-tenant event access is forbidden." }
          });
          return;
        }
      }

      if (!realtimeBroker) {
        response.status(503).json({
          error: { code: "REALTIME_UNAVAILABLE", message: "Realtime updates are temporarily unavailable." }
        });
        return;
      }

      await withOrganizationContext(
        pool,
        request.auth,
        organizationId,
        (client) => loadCurrentOrganizationMembership(client, organizationId)
      );
    } catch (error) {
      if (error instanceof InputValidationError) {
        response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Request data is invalid." } });
        return;
      }
      respondOrganizationResourceError(response, error, "Realtime");
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    response.write("retry: 3000\n: connected\n\n");

    const lastEventId = request.headers["last-event-id"];
    if (typeof lastEventId === "string" && lastEventId.trim()) {
      for (const missed of realtimeBroker.replaySince(organizationId, lastEventId)) {
        if (!response.writableEnded) response.write(formatSseFrame(missed));
      }
    }

    let closed = false;
    let heartbeatTimer = null;
    let unsubscribe = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      unsubscribe();
      if (!response.writableEnded) response.end();
    };

    unsubscribe = realtimeBroker.subscribe(
      organizationId,
      (event) => {
        if (response.writableEnded || event.organizationId !== organizationId) return;
        response.write(formatSseFrame(event));
      },
      { onClose: cleanup }
    );

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (!response.writableEnded) response.write(": ping\n\n");
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    request.on("close", cleanup);
    response.on("close", cleanup);
  });

  return router;
}
