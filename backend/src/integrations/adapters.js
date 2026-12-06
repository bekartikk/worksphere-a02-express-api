import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  IntegrationSecurityError,
  SsrfBlockedError,
  assertNoSensitiveMetadata,
  assertSafeOutboundWebhookUrl,
  createPinnedHttpsFetch,
  normalizeUuid,
  resolveAndVerifySafeHost,
  sanitizeIntegrationRecord,
  signWorkSphereWebhookPayload
} from "./security.js";

export const INTEGRATION_PROVIDERS = Object.freeze(["webhook", "slack", "github", "email"]);
export const INTEGRATION_PROVIDER_SET = new Set(INTEGRATION_PROVIDERS);

export const SUPPORTED_WEBHOOK_EVENTS = Object.freeze([
  "task.created",
  "task.updated",
  "task.assigned",
  "task.comment_added",
  "project.created",
  "invitation.created",
  "integration.test"
]);
const SUPPORTED_WEBHOOK_EVENT_SET = new Set(SUPPORTED_WEBHOOK_EVENTS);
const EMAIL_PATTERN = /^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/u;

export const INTEGRATION_PRODUCTION_PREREQUISITES = Object.freeze({
  database: "Migration 0011_tenant_integrations.sql with FORCE RLS, column-level secret ACLs, and AES-256-GCM envelope encryption",
  replayStore: "Authoritative PostgreSQL webhook_replay_ledger (0011) across API instances (optionally fronted by Redis SET NX EX once provisioned)",
  outboundNetwork: "Live HTTPS egress proxy/egress firewall paired with DNS-rebinding pinning before production delivery"
});

export class OutboundDeliveryError extends Error {
  constructor(message, { code = "WEBHOOK_DELIVERY_FAILED", status = 502, retryable = true } = {}) {
    super(message);
    this.name = "OutboundDeliveryError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export function classifyHttpDeliveryFailure(status) {
  if (status === 408 || status === 429 || status >= 500) {
    return { retryable: true, code: `UPSTREAM_HTTP_${status}` };
  }
  return { retryable: false, code: `UPSTREAM_HTTP_${status}` };
}

export function validateWebhookRegistrationInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Request body must be a JSON object.");
  }
  const allowedKeys = new Set(["provider", "name", "targetUrl", "events", "signingSecret"]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new IntegrationSecurityError(400, "INVALID_REQUEST", `Unexpected field "${key}".`);
    }
  }
  const provider = input.provider ?? "webhook";
  if (provider !== "webhook" && provider !== "slack") {
    throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Outbound registration supports webhook or slack provider.");
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length < 2 || name.length > 80 || /[\r\n\u0000-\u001f]/.test(name)) {
    throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Integration name must be 2..80 printable characters.");
  }
  const targetUrl = assertSafeOutboundWebhookUrl(input.targetUrl);

  if (!Array.isArray(input.events) || input.events.length === 0 || input.events.length > 20) {
    throw new IntegrationSecurityError(400, "INVALID_REQUEST", "At least one supported webhook event is required.");
  }
  const events = [];
  const seen = new Set();
  for (const evt of input.events) {
    if (typeof evt !== "string" || !SUPPORTED_WEBHOOK_EVENT_SET.has(evt)) {
      throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Unsupported webhook event name.");
    }
    if (!seen.has(evt)) {
      seen.add(evt);
      events.push(evt);
    }
  }

  const secret = input.signingSecret;
  if (typeof secret !== "string" || secret.length < 16 || secret.length > 256 || /\s/.test(secret)) {
    throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Signing secret must be 16..256 non-whitespace characters.");
  }

  return { provider, name, targetUrl, events, signingSecret: secret };
}

export function createHttpWebhookTransport({
  fetchImpl = globalThis.fetch,
  httpsRequestImpl = undefined,
  lookupFn = dnsLookup,
  timeoutMs = 5000,
  nowFn = () => Math.floor(Date.now() / 1000)
} = {}) {
  if (typeof fetchImpl !== "function" && typeof httpsRequestImpl !== "function") {
    throw new TypeError("fetchImpl or httpsRequestImpl function is required.");
  }
  return async function sendWebhook({
    organizationId,
    targetUrl,
    signingSecret,
    eventType,
    idempotencyKey,
    payload
  }) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    if (typeof eventType !== "string" || !SUPPORTED_WEBHOOK_EVENT_SET.has(eventType)) {
      throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Unsupported webhook event type.");
    }
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 255) {
      throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Valid idempotencyKey is required.");
    }
    assertNoSensitiveMetadata(payload);

    const { url, resolvedAddresses } = await resolveAndVerifySafeHost(targetUrl, { lookupFn });
    const parsedTarget = new URL(url);
    const transportFetch = typeof httpsRequestImpl === "function" || fetchImpl === globalThis.fetch
      ? createPinnedHttpsFetch({
          expectedHostname: parsedTarget.hostname,
          resolvedAddresses,
          timeoutMs,
          ...(typeof httpsRequestImpl === "function" ? { requestImpl: httpsRequestImpl } : {})
        })
      : fetchImpl;

    const envelope = {
      id: idempotencyKey.trim(),
      event: eventType,
      organizationId: orgId,
      occurredAt: new Date(nowFn() * 1000).toISOString(),
      data: payload ?? {}
    };
    const signed = signWorkSphereWebhookPayload({
      secret: signingSecret,
      payload: envelope,
      timestampSeconds: nowFn()
    });

    let response;
    try {
      response = await transportFetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "WorkSphere-Webhooks/1.0",
          "X-WorkSphere-Event": eventType,
          "X-WorkSphere-Delivery": envelope.id,
          "X-WorkSphere-Organization": orgId,
          "X-WorkSphere-Signature": signed.signatureHeader
        },
        body: signed.rawBody
      });
    } catch (error) {
      if (error instanceof SsrfBlockedError) {
        throw new OutboundDeliveryError(error.message, {
          code: error.code,
          status: 400,
          retryable: false
        });
      }
      throw new OutboundDeliveryError("Webhook HTTP transport failed or timed out.", {
        code: error?.name === "TimeoutError" || error?.name === "AbortError" ? "WEBHOOK_TIMEOUT" : "WEBHOOK_NETWORK_ERROR",
        status: 504,
        retryable: true
      });
    }

    if (response.status >= 300 && response.status < 400) {
      throw new OutboundDeliveryError("Webhook redirects are forbidden.", {
        code: "SSRF_TARGET_BLOCKED",
        status: 400,
        retryable: false
      });
    }
    if (!response.ok) {
      const classification = classifyHttpDeliveryFailure(response.status);
      throw new OutboundDeliveryError(`Webhook receiver responded with HTTP ${response.status}.`, {
        code: classification.code,
        status: response.status >= 500 || response.status === 429 ? 502 : 422,
        retryable: classification.retryable
      });
    }

    return {
      delivered: true,
      status: response.status,
      deliveryId: envelope.id,
      organizationId: orgId
    };
  };
}

/**
 * Isolated single-process in-memory integration registry for DB-free unit and HTTP tests ONLY.
 * Do NOT treat this store as persistent multi-instance production storage.
 */
export class InMemoryIntegrationStore {
  constructor() {
    this._records = new Map(); // id -> internal record
  }

  register({ organizationId, provider, name, targetUrl, events, signingSecret, createdByUserId }) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const actorId = normalizeUuid(createdByUserId, "createdByUserId");
    const id = randomUUID();
    const secretFingerprint = createHash("sha256").update(signingSecret).digest("hex").slice(0, 12);
    const record = {
      id,
      organizationId: orgId,
      provider,
      name,
      status: "active",
      targetUrl,
      events: [...events],
      signingSecret,
      secretFingerprint,
      createdByUserId: actorId,
      createdAt: new Date().toISOString()
    };
    this._records.set(id, record);
    return sanitizeIntegrationRecord(record);
  }

  listByOrganization(organizationId) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const results = [];
    for (const record of this._records.values()) {
      if (record.organizationId === orgId) {
        results.push(sanitizeIntegrationRecord(record));
      }
    }
    return results;
  }

  getForTenant(organizationId, integrationId) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const id = normalizeUuid(integrationId, "integrationId");
    const record = this._records.get(id);
    if (!record || record.organizationId !== orgId) return null;
    return record;
  }

  findInboundProviderSecret(organizationId, provider, { integrationId = null } = {}) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const targetIntegrationId = integrationId !== null && integrationId !== undefined
      ? normalizeUuid(integrationId, "integrationId")
      : null;

    const matches = [];
    for (const record of this._records.values()) {
      if (record.organizationId !== orgId || record.status !== "active" || record.revokedAt) continue;
      const providerMatches =
        record.provider === provider ||
        (provider === "worksphere" && record.provider === "webhook");
      if (!providerMatches) continue;
      if (targetIntegrationId !== null) {
        if (record.id === targetIntegrationId) return record;
        continue;
      }
      matches.push(record);
    }
    if (targetIntegrationId !== null || matches.length === 0) return null;
    if (matches.length > 1) return Object.freeze({ ambiguous: true });
    return matches[0];
  }

  revoke(organizationId, integrationId) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const id = normalizeUuid(integrationId, "integrationId");
    const record = this._records.get(id);
    if (!record || record.organizationId !== orgId) return false;
    this._records.delete(id);
    return true;
  }
}

/**
 * Process-local replay guard for DB-free webhook verification tests ONLY.
 * Production deployments require Redis SET NX EX or a shared DB unique index.
 */
export class InMemoryWebhookReplayStore {
  constructor({ ttlMs = 300_000, nowFn = Date.now, maxEntries = 10_000 } = {}) {
    this._ttlMs = ttlMs;
    this._nowFn = nowFn;
    this._maxEntries = maxEntries;
    this._seen = new Map();
  }

  recordOnce({ provider, organizationId, integrationId, deliveryId }) {
    if (typeof deliveryId !== "string" || !deliveryId.trim() || deliveryId.length > 255) {
      return { accepted: false, reason: "INVALID_DELIVERY_ID" };
    }
    const orgId = normalizeUuid(organizationId, "organizationId");
    const intId = normalizeUuid(integrationId, "integrationId");
    const now = this._nowFn();
    for (const [k, expiresAt] of this._seen) {
      if (expiresAt <= now) this._seen.delete(k);
    }
    const key = `${provider}:${orgId}:${intId}:${deliveryId.trim()}`;
    if (this._seen.has(key)) {
      return { accepted: false, reason: "DUPLICATE_DELIVERY" };
    }
    if (this._seen.size >= this._maxEntries) {
      const oldest = this._seen.keys().next().value;
      if (oldest !== undefined) this._seen.delete(oldest);
    }
    const effectiveTtlMs = provider === "github" ? Math.max(this._ttlMs, 86_400_000) : this._ttlMs;
    this._seen.set(key, now + effectiveTtlMs);
    return { accepted: true };
  }
}

/**
 * In-memory email adapter for unit tests ONLY (no real SMTP transport configured).
 */
export class InMemoryEmailAdapter {
  constructor() {
    this._sentKeys = new Set();
    this._messages = [];
  }

  async sendTransactional({ organizationId, idempotencyKey, to, subject, template, data = {} }) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    if (typeof to !== "string" || !EMAIL_PATTERN.test(to.trim())) {
      throw new IntegrationSecurityError(400, "INVALID_EMAIL", "Valid recipient email is required.");
    }
    if (typeof subject !== "string" || !subject.trim() || /[\r\n]/.test(subject)) {
      throw new IntegrationSecurityError(400, "INVALID_SUBJECT", "Email subject cannot contain newlines or be empty.");
    }
    assertNoSensitiveMetadata(data);
    const key = `${orgId}:${idempotencyKey}`;
    if (this._sentKeys.has(key)) {
      return { sent: false, duplicate: true, organizationId: orgId };
    }
    this._sentKeys.add(key);
    const entry = Object.freeze({
      organizationId: orgId,
      idempotencyKey,
      to: to.trim().toLowerCase(),
      subject: subject.trim(),
      template: String(template ?? "notification"),
      data: Object.freeze({ ...data })
    });
    this._messages.push(entry);
    return { sent: true, duplicate: false, organizationId: orgId };
  }

  listByOrganization(organizationId) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    return this._messages.filter((m) => m.organizationId === orgId);
  }
}
