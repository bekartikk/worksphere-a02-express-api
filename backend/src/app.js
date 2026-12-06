import express from "express";
import helmet from "helmet";
import { env } from "./config/env.js";
import { createCorsMiddleware, resolveCorsOrigins } from "./config/cors.js";
import { createHealthRouter } from "./routes/health.js";
import { pool as defaultPool, checkDatabase } from "./db/pool.js";
import { createOrganizationRouter } from "./routes/organizations.js";
import { createPlatformRouter } from "./routes/platform.js";
import { createProjectsRouter } from "./routes/projects.js";
import { createAttachmentsRouter } from "./routes/attachments.js";
import { createTasksRouter } from "./routes/tasks.js";
import { createOrganizationInvitationRouter, createInvitationAcceptanceRouter } from "./routes/invitations.js";
import { createTeamsRouter } from "./routes/teams.js";
import { createOrganizationMembersRouter } from "./routes/organization-members.js";
import { createAnalyticsRouter } from "./routes/analytics.js";
import { createEventsRouter } from "./routes/events.js";
import { createInboundWebhookRouter, createOrganizationIntegrationsRouter } from "./routes/integrations.js";
import { TenantRealtimeBroker } from "./realtime/broker.js";
import { createAnalyticsServiceClient } from "./analytics/client.js";
import { isAuthenticationPath, proxyAuthenticationRequest } from "./gateway/auth-proxy.js";
import { createJsonErrorHandler } from "./middleware/error-handler.js";
import { createLocalFilesystemStorage } from "./attachments/storage/local-filesystem.js";
import { createUnavailableMalwareScanner } from "./attachments/malware-scanner.js";

const defaultAttachmentStorage = env.attachmentStorageRoot
  ? createLocalFilesystemStorage({ rootDirectory: env.attachmentStorageRoot })
  : null;
const defaultAttachmentScanner = createUnavailableMalwareScanner();

export function createBusinessApp({
  pool = defaultPool,
  nodeEnv = env.nodeEnv,
  corsOrigins = env.corsOrigins,
  authServiceOrigin = env.authServiceOrigin,
  authReadinessRequired = env.authReadinessRequired,
  trustedProxyAddresses = env.trustedProxyAddresses,
  checkDatabaseFn = checkDatabase,
  checkAuthServiceFn,
  realtimeBroker = new TenantRealtimeBroker(),
  integrationStore = null,
  webhookReplayStore = null,
  webhookTransport = null,
  attachmentStorage = defaultAttachmentStorage,
  attachmentScanner = defaultAttachmentScanner,
  attachmentLogger = console,
  onVerifiedWebhook,
  integrationLookupFn,
  webhookNowSecondsFn,
  analyticsClient = createAnalyticsServiceClient({
    origin: env.analyticsServiceOrigin,
    nodeEnv,
    keyId: env.analyticsHmacKeyId,
    signingKey: env.analyticsHmacKey,
    timeoutMs: env.analyticsTimeoutMs
  })
} = {}) {
  const businessApp = express();
  const allowedOrigins = Array.isArray(corsOrigins) ? corsOrigins : resolveCorsOrigins(corsOrigins);

  businessApp.disable("x-powered-by");
  businessApp.set("trust proxy", trustedProxyAddresses.length > 0 ? trustedProxyAddresses : false);
  businessApp.use(helmet());
  businessApp.use(createCorsMiddleware(allowedOrigins));
  businessApp.use("/api/v1", (_request, response, next) => {
    response.setHeader("Cache-Control", "private, no-store");
    next();
  });
  businessApp.use((request, response, next) => {
    if (!isAuthenticationPath(request.originalUrl ?? "")) return next();
    proxyAuthenticationRequest(request, response, authServiceOrigin, { clientIp: request.ip });
  });
  businessApp.use(
    "/api/v1/integrations/webhooks",
    createInboundWebhookRouter({
      integrationStore,
      replayStore: webhookReplayStore,
      onVerifiedWebhook,
      nowSecondsFn: webhookNowSecondsFn
    })
  );
  businessApp.use(express.json({ limit: "1mb" }));

  businessApp.get("/api/v1", (_request, response) => {
    response.json({ name: "WorkSphere API", version: "v1" });
  });

  businessApp.use("/api/v1/health", createHealthRouter({
    nodeEnv, checkDatabaseFn, authReadinessRequired, authServiceOrigin, checkAuthServiceFn
  }));
  businessApp.use("/api/v1/organizations", createOrganizationRouter({ pool, nodeEnv, corsOrigins: allowedOrigins }));
  businessApp.use("/api/v1/organizations/:organizationId/projects", createProjectsRouter({ pool, nodeEnv, corsOrigins: allowedOrigins }));
  businessApp.use("/api/v1/organizations/:organizationId", createAttachmentsRouter({
    pool, nodeEnv, corsOrigins: allowedOrigins, storage: attachmentStorage,
    scanner: attachmentScanner, logger: attachmentLogger
  }));
  businessApp.use("/api/v1/organizations/:organizationId/invitations", createOrganizationInvitationRouter({ pool, nodeEnv, corsOrigins: allowedOrigins }));
  businessApp.use("/api/v1/organizations/:organizationId/teams", createTeamsRouter({ pool, nodeEnv, corsOrigins: allowedOrigins }));
  businessApp.use("/api/v1/organizations/:organizationId/members", createOrganizationMembersRouter({ pool, nodeEnv, corsOrigins: allowedOrigins }));
  businessApp.use("/api/v1/organizations/:organizationId/analytics", createAnalyticsRouter({ pool, nodeEnv, corsOrigins: allowedOrigins, analyticsClient }));
  businessApp.use("/api/v1/organizations/:organizationId/events", createEventsRouter({ pool, nodeEnv, corsOrigins: allowedOrigins, realtimeBroker }));
  businessApp.use(
    "/api/v1/organizations/:organizationId/integrations",
    createOrganizationIntegrationsRouter({
      pool,
      nodeEnv,
      corsOrigins: allowedOrigins,
      integrationStore,
      webhookTransport,
      lookupFn: integrationLookupFn
    })
  );
  businessApp.use("/api/v1/invitations", createInvitationAcceptanceRouter({ pool, nodeEnv, corsOrigins: allowedOrigins }));
  businessApp.use("/api/v1/organizations/:organizationId", createTasksRouter({ pool, nodeEnv, corsOrigins: allowedOrigins, realtimeBroker }));
  businessApp.use("/api/v1/platform", createPlatformRouter({ pool, nodeEnv }));

  businessApp.use((_request, response) => {
    response.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  businessApp.use(createJsonErrorHandler("Unhandled API request error"));
  return businessApp;
}

export const app = createBusinessApp();
