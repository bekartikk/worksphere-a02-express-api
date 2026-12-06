import { createHash, randomUUID } from "node:crypto";
import express, { Router } from "express";
import { sessionCookieName } from "../auth/sessions.js";
import { createRateLimiter, createStateChangingOriginGuard } from "../auth/request-security.js";
import { createAuthenticationMiddleware } from "../middleware/authenticate.js";
import { loadCurrentOrganizationMembership, withOrganizationContext } from "../organizations/authorization.js";
import { OrganizationApiError, OrganizationForbiddenError } from "../organizations/errors.js";
import { InputValidationError, parseOrganizationId } from "../tasks/validation.js";
import {
  IntegrationSecurityError,
  normalizeUuid,
  resolveAndVerifySafeHost,
  sanitizeIntegrationRecord,
  verifyGitHubWebhookSignature,
  verifySlackWebhookSignature,
  verifyWorkSphereWebhookSignature
} from "../integrations/security.js";
import {
  OutboundDeliveryError,
  validateWebhookRegistrationInput
} from "../integrations/adapters.js";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const INBOUND_PROVIDERS = new Set(["worksphere", "github", "slack"]);

function canManageIntegrations(role) {
  return role === "owner" || role === "admin";
}

function assertNoTenantOverride(request, organizationId) {
  const candidates = [
    request.query?.organization_id,
    request.query?.organizationId,
    request.headers["x-organization-id"],
    request.body && typeof request.body === "object" ? request.body.organizationId : undefined,
    request.body && typeof request.body === "object" ? request.body.organization_id : undefined
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && String(candidate).trim().toLowerCase() !== organizationId) {
      throw new IntegrationSecurityError(403, "CROSS_TENANT_FORBIDDEN", "Cross-tenant integration access is forbidden.");
    }
  }
}

function respondIntegrationError(response, error) {
  if (error instanceof InputValidationError) {
    response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Request data is invalid." } });
    return;
  }
  if (error instanceof IntegrationSecurityError || error instanceof OrganizationApiError) {
    response.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof OutboundDeliveryError) {
    response.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  response.status(503).json({
    error: { code: "INTEGRATIONS_UNAVAILABLE", message: "Integration service is temporarily unavailable." }
  });
}

export function createOrganizationIntegrationsRouter({
  pool,
  nodeEnv,
  corsOrigins = [],
  integrationStore = null,
  webhookTransport = null,
  lookupFn
} = {}) {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticationMiddleware({ pool, cookieName: sessionCookieName(nodeEnv) });
  const readLimiter = createRateLimiter({ limit: 120, windowMs: RATE_LIMIT_WINDOW_MS });
  const writeLimiter = createRateLimiter({ limit: 40, windowMs: RATE_LIMIT_WINDOW_MS });

  router.use(createStateChangingOriginGuard(corsOrigins));

  async function withAdminIntegrationContext(request, response, callback) {
    const organizationId = parseOrganizationId(request.params.organizationId);
    assertNoTenantOverride(request, organizationId);
    if (!integrationStore) {
      response.status(503).json({
        error: { code: "INTEGRATIONS_UNAVAILABLE", message: "Persistent integration storage is not configured." }
      });
      return { handled: true };
    }
    const result = await withOrganizationContext(
      pool,
      request.auth,
      organizationId,
      async (client) => {
        const membership = await loadCurrentOrganizationMembership(client, organizationId);
        if (!canManageIntegrations(membership.role)) {
          throw new OrganizationForbiddenError("Only organization owners and admins may manage integrations.");
        }
        return callback({ organizationId, membership, client });
      }
    );
    return { handled: false, result };
  }

  router.get("/", readLimiter, authenticate, async (request, response) => {
    try {
      const outcome = await withAdminIntegrationContext(
        request,
        response,
        ({ organizationId, client }) => integrationStore.listByOrganization(organizationId, { client })
      );
      if (outcome.handled) return;
      response.status(200).json({ integrations: outcome.result });
    } catch (error) {
      respondIntegrationError(response, error);
    }
  });

  router.post("/webhooks", writeLimiter, authenticate, async (request, response) => {
    try {
      const organizationId = parseOrganizationId(request.params.organizationId);
      assertNoTenantOverride(request, organizationId);
      if (!integrationStore) {
        response.status(503).json({
          error: { code: "INTEGRATIONS_UNAVAILABLE", message: "Persistent integration storage is not configured." }
        });
        return;
      }
      const input = validateWebhookRegistrationInput(request.body);
      await resolveAndVerifySafeHost(input.targetUrl, lookupFn ? { lookupFn } : undefined);
      const outcome = await withAdminIntegrationContext(
        request,
        response,
        ({ membership, client }) => integrationStore.register({
          organizationId,
          provider: input.provider,
          name: input.name,
          targetUrl: input.targetUrl,
          events: input.events,
          signingSecret: input.signingSecret,
          createdByUserId: membership.actorId
        }, { client })
      );
      if (outcome.handled) return;
      response.status(201).json({ integration: sanitizeIntegrationRecord(outcome.result) });
    } catch (error) {
      respondIntegrationError(response, error);
    }
  });

  router.post("/webhooks/:integrationId/test", writeLimiter, authenticate, async (request, response) => {
    try {
      const outcome = await withAdminIntegrationContext(
        request,
        response,
        async ({ organizationId, membership, client }) => {
          const integration = typeof integrationStore.getForDelivery === "function"
            ? await integrationStore.getForDelivery(organizationId, request.params.integrationId, { client })
            : await integrationStore.getForTenant(organizationId, request.params.integrationId, { client });
          return { organizationId, membership, integration };
        }
      );
      if (outcome.handled) return;
      const { organizationId, membership, integration } = outcome.result;
      if (!integration) {
        response.status(404).json({ error: { code: "INTEGRATION_NOT_FOUND", message: "Integration not found." } });
        return;
      }
      if (!webhookTransport) {
        response.status(503).json({
          error: { code: "WEBHOOK_TRANSPORT_UNAVAILABLE", message: "Outbound webhook delivery transport is not configured." }
        });
        return;
      }
      const delivery = await webhookTransport({
        organizationId,
        targetUrl: integration.targetUrl,
        signingSecret: integration.signingSecret,
        eventType: "integration.test",
        idempotencyKey: `test:${integration.id}:${randomUUID()}`,
        payload: {
          integrationId: integration.id,
          provider: integration.provider,
          initiatedByUserId: membership.actorId
        }
      });
      response.status(200).json({ delivery });
    } catch (error) {
      respondIntegrationError(response, error);
    }
  });

  router.delete("/:integrationId", writeLimiter, authenticate, async (request, response) => {
    try {
      const outcome = await withAdminIntegrationContext(
        request,
        response,
        ({ organizationId, client }) => integrationStore.revoke(organizationId, request.params.integrationId, { client })
      );
      if (outcome.handled) return;
      if (!outcome.result) {
        response.status(404).json({ error: { code: "INTEGRATION_NOT_FOUND", message: "Integration not found." } });
        return;
      }
      response.status(204).end();
    } catch (error) {
      respondIntegrationError(response, error);
    }
  });

  return router;
}

export function createInboundWebhookRouter({
  integrationStore = null,
  replayStore = null,
  onVerifiedWebhook = async () => {},
  nowSecondsFn = () => Math.floor(Date.now() / 1000)
} = {}) {
  const router = Router({ mergeParams: true });
  const inboundLimiter = createRateLimiter({ limit: 120, windowMs: RATE_LIMIT_WINDOW_MS });

  const rawBodyMiddleware = express.raw({ type: "*/*", limit: "256kb" });

  async function handleInboundWebhook(request, response) {
    try {
      const provider = String(request.params.provider ?? "").trim().toLowerCase();
      if (!INBOUND_PROVIDERS.has(provider)) {
        response.status(404).json({ error: { code: "UNKNOWN_PROVIDER", message: "Webhook provider not found." } });
        return;
      }
      const organizationId = parseOrganizationId(request.params.organizationId);
      const integrationId = request.params.integrationId !== undefined
        ? normalizeUuid(request.params.integrationId, "integrationId")
        : null;
      if (!integrationStore || !replayStore) {
        response.status(503).json({
          error: { code: "INTEGRATIONS_UNAVAILABLE", message: "Webhook verification backend is not configured." }
        });
        return;
      }

      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(typeof request.body === "string" ? request.body : "", "utf8");
      if (rawBody.length === 0) {
        response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Webhook payload body is required." } });
        return;
      }

      const lookup = await integrationStore.findInboundProviderSecret(
        organizationId,
        provider,
        integrationId !== null ? { integrationId } : undefined
      );
      if (lookup?.ambiguous === true) {
        response.status(409).json({
          error: {
            code: "AMBIGUOUS_INTEGRATION",
            message: "Multiple active integrations exist for this provider; specify integrationId in the webhook path."
          }
        });
        return;
      }
      if (!lookup) {
        response.status(404).json({ error: { code: "INTEGRATION_NOT_FOUND", message: "Webhook integration is not configured." } });
        return;
      }
      const integration = lookup;

      const nowSeconds = nowSecondsFn();
      let deliveryId = "";
      if (provider === "worksphere") {
        verifyWorkSphereWebhookSignature({
          secret: integration.signingSecret,
          signatureHeader: request.headers["x-worksphere-signature"],
          rawBody,
          nowSeconds
        });
        deliveryId = String(request.headers["x-worksphere-delivery"] ?? "").trim();
      } else if (provider === "github") {
        verifyGitHubWebhookSignature({
          secret: integration.signingSecret,
          signatureHeader: request.headers["x-hub-signature-256"],
          rawBody
        });
        deliveryId = String(request.headers["x-github-delivery"] ?? "").trim();
      } else if (provider === "slack") {
        const verified = verifySlackWebhookSignature({
          signingSecret: integration.signingSecret,
          signatureHeader: request.headers["x-slack-signature"],
          timestampHeader: request.headers["x-slack-request-timestamp"],
          rawBody,
          nowSeconds
        });
        const explicitDelivery = String(request.headers["x-slack-delivery"] ?? "").trim();
        const bodyDigest = createHash("sha256").update(rawBody).digest("hex");
        deliveryId = explicitDelivery || `slack:${verified.timestampSeconds}:${bodyDigest}`;
      }

      if (!deliveryId) {
        response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Webhook delivery identifier is required." } });
        return;
      }

      let parsedPayload;
      try {
        parsedPayload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Webhook payload must be valid JSON." } });
        return;
      }
      if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
        response.status(400).json({ error: { code: "INVALID_REQUEST", message: "Webhook payload must be a JSON object." } });
        return;
      }
      const bodyOrg = parsedPayload.organizationId ?? parsedPayload.organization_id;
      if (bodyOrg !== undefined && String(bodyOrg).trim().toLowerCase() !== organizationId) {
        response.status(403).json({ error: { code: "CROSS_TENANT_FORBIDDEN", message: "Webhook payload tenant mismatch." } });
        return;
      }

      const replayCheck = await replayStore.recordOnce({
        provider,
        organizationId,
        integrationId: integration.id,
        deliveryId
      });
      if (!replayCheck.accepted) {
        const status = replayCheck.reason === "DUPLICATE_DELIVERY" ? 409 : 400;
        response.status(status).json({ error: { code: replayCheck.reason, message: "Duplicate or invalid webhook delivery." } });
        return;
      }

      const eventName = String(
        request.headers["x-worksphere-event"] ??
        request.headers["x-github-event"] ??
        parsedPayload.type ??
        parsedPayload.event ??
        `${provider}.webhook`
      );
      await onVerifiedWebhook({
        provider,
        organizationId,
        integrationId: integration.id,
        deliveryId,
        eventName,
        payload: parsedPayload
      });
      response.status(202).json({
        accepted: true,
        provider,
        organizationId,
        integrationId: integration.id,
        deliveryId
      });
    } catch (error) {
      respondIntegrationError(response, error);
    }
  }

  router.post("/:provider/:organizationId/:integrationId", inboundLimiter, rawBodyMiddleware, handleInboundWebhook);
  router.post("/:provider/:organizationId", inboundLimiter, rawBodyMiddleware, handleInboundWebhook);

  return router;
}
