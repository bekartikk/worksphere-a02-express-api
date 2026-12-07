import { PermanentJobError, normalizeIdempotencyKey, normalizeUuid, validateJobDefinition } from "./contracts.js";

/**
 * Process-local idempotent sink for unit/HTTP tests ONLY.
 * In production, idempotency MUST be backed by a shared persistent store
 * (PostgreSQL unique `(organization_id, idempotency_key)` / Redis SET NX).
 */
export class InMemoryNotificationSink {
  constructor() {
    this._deliveredKeys = new Set();
    this._deliveries = [];
  }

  async deliver(event) {
    const key = `${event.organizationId}:${event.idempotencyKey}`;
    if (this._deliveredKeys.has(key)) {
      return { delivered: false, duplicate: true };
    }
    this._deliveredKeys.add(key);
    this._deliveries.push(Object.freeze({ ...event }));
    return { delivered: true, duplicate: false };
  }

  listByOrganization(organizationId) {
    const canonical = organizationId.toLowerCase();
    return this._deliveries.filter((entry) => entry.organizationId === canonical);
  }
}

export const HANDLER_READINESS_SYMBOL = Symbol("worksphere.handlerReadiness");

function createUnavailableHandlerError(message, code) {
  const err = new Error(message);
  err.code = code;
  err.retryable = true;
  return err;
}

async function runWithTimeout(operation, timeoutMs, timeoutCode) {
  const controller = new AbortController();
  let timer;
  let timedOut = false;
  const timeoutError = new Error(`Handler timed out (${timeoutCode}); outcome may be uncertain if transport did not abort.`);
  timeoutError.code = timeoutCode;
  timeoutError.retryable = true;
  timeoutError.cancellationRequested = true;
  timeoutError.outcomeUncertain = true;

  const operationPromise = Promise.resolve().then(() => operation(controller.signal));
  // Prevent late rejections after timeout from becoming unhandled rejections.
  operationPromise.catch(() => {});

  try {
    return await Promise.race([
      operationPromise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
    if (timedOut) {
      controller.abort(timeoutError);
    }
  }
}

const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DISALLOWED_TEST_PROVIDER_PATTERN = /^(?:in[-_]?memory|fake|mock|noop|stub)$/i;

function safeCanonicalUuid(value) {
  try {
    return normalizeUuid(value, "id");
  } catch {
    return null;
  }
}

function safeIdempotencyKey(value) {
  try {
    return normalizeIdempotencyKey(value);
  } catch {
    return null;
  }
}

export function validateInvitationDeliveryReceipt(result, expected = null) {
  if (!result || typeof result !== "object") return false;
  const receipt = typeof result.receiptId === "string"
    ? result.receiptId.trim()
    : typeof result.deliveryId === "string"
      ? result.deliveryId.trim()
      : "";
  if (!receipt || receipt.length > 255 || /[\u0000-\u001f\u007f]/.test(receipt)) {
    return false;
  }
  if (result.delivered !== true && result.queuedEmail !== true) {
    return false;
  }
  const provider = typeof result.provider === "string" ? result.provider.trim() : "";
  if (!PROVIDER_NAME_PATTERN.test(provider) || DISALLOWED_TEST_PROVIDER_PATTERN.test(provider)) {
    return false;
  }
  const resultOrgId = safeCanonicalUuid(result.organizationId);
  const resultInvitationId = safeCanonicalUuid(result.invitationId);
  const resultIdempotencyKey = safeIdempotencyKey(result.idempotencyKey);
  if (!resultOrgId || !resultInvitationId || !resultIdempotencyKey) {
    return false;
  }
  if (expected && typeof expected === "object") {
    const expectedOrgId = safeCanonicalUuid(expected.organizationId);
    const expectedInvitationId = safeCanonicalUuid(expected.invitationId);
    const expectedIdempotencyKey = safeIdempotencyKey(expected.idempotencyKey);
    if (!expectedOrgId || resultOrgId !== expectedOrgId) {
      return false;
    }
    if (!expectedInvitationId || resultInvitationId !== expectedInvitationId) {
      return false;
    }
    if (!expectedIdempotencyKey || resultIdempotencyKey !== expectedIdempotencyKey) {
      return false;
    }
  }
  return true;
}

export function getHandlerReadiness({
  notificationSink,
  workflowExecutor,
  invitationDispatcher,
  webhookSender
} = {}) {
  return Object.freeze({
    "task.notification": Boolean(notificationSink && typeof notificationSink.deliver === "function"),
    "workflow.action": typeof workflowExecutor === "function",
    "invitation.notification": typeof invitationDispatcher === "function",
    "webhook.delivery": typeof webhookSender === "function"
  });
}

export function createJobHandlers({
  notificationSink,
  workflowExecutor,
  invitationDispatcher,
  webhookSender,
  timeoutMs = 10_000
} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 60_000) {
    throw new RangeError("Handler timeoutMs must be an integer between 50 and 60000.");
  }

  const readiness = getHandlerReadiness({
    notificationSink,
    workflowExecutor,
    invitationDispatcher,
    webhookSender
  });

  const handlers = {
    async "task.notification"(job) {
      if (!notificationSink || typeof notificationSink.deliver !== "function") {
        throw createUnavailableHandlerError(
          "Notification sink is not configured.",
          "NOTIFICATION_SINK_UNAVAILABLE"
        );
      }
      const result = await runWithTimeout(
        (signal) => notificationSink.deliver({
          organizationId: job.organizationId,
          idempotencyKey: job.idempotencyKey,
          taskId: job.payload.taskId,
          projectId: job.payload.projectId,
          recipientUserId: job.payload.recipientUserId,
          actorUserId: job.payload.actorUserId,
          eventType: job.payload.eventType,
          taskVersion: job.payload.taskVersion,
          summary: job.payload.summary
        }, { signal }),
        timeoutMs,
        "NOTIFICATION_DELIVERY_TIMEOUT"
      );
      if (!result || (result.delivered !== true && result.duplicate !== true)) {
        const err = new Error("Notification sink did not confirm delivery.");
        err.code = "NOTIFICATION_DELIVERY_REJECTED";
        err.retryable = true;
        throw err;
      }
      return result;
    },

    async "workflow.action"(job) {
      if (typeof workflowExecutor !== "function") {
        throw createUnavailableHandlerError(
          "Workflow executor is not configured.",
          "WORKFLOW_EXECUTOR_UNAVAILABLE"
        );
      }
      const result = await runWithTimeout(
        (signal) => workflowExecutor(job.payload, { ...job, signal }),
        timeoutMs,
        "WORKFLOW_EXECUTION_TIMEOUT"
      );
      if (!result || result.executed !== true) {
        const err = new Error("Workflow executor did not confirm execution.");
        err.code = "WORKFLOW_EXECUTION_FAILED";
        err.retryable = true;
        throw err;
      }
      return result;
    },

    async "invitation.notification"(job) {
      if (typeof invitationDispatcher !== "function") {
        throw createUnavailableHandlerError(
          "Invitation delivery transport is not configured.",
          "INVITATION_DELIVERY_UNAVAILABLE"
        );
      }
      const result = await runWithTimeout(
        (signal) => invitationDispatcher(job.payload, { ...job, signal }),
        timeoutMs,
        "INVITATION_DELIVERY_TIMEOUT"
      );
      if (!validateInvitationDeliveryReceipt(result, {
        organizationId: job.organizationId,
        invitationId: job.payload.invitationId,
        idempotencyKey: job.idempotencyKey
      })) {
        const err = new Error("Invitation transport did not provide a valid bound delivery or durable queue receipt.");
        err.code = "INVITATION_DELIVERY_REJECTED";
        err.retryable = true;
        throw err;
      }
      return result;
    },

    async "webhook.delivery"(job) {
      if (typeof webhookSender !== "function") {
        throw createUnavailableHandlerError(
          "Webhook transport is not configured.",
          "WEBHOOK_TRANSPORT_UNAVAILABLE"
        );
      }
      return runWithTimeout(
        (signal) => webhookSender(job.payload, { ...job, signal }),
        timeoutMs,
        "WEBHOOK_DELIVERY_TIMEOUT"
      );
    }
  };
  Object.defineProperty(handlers, HANDLER_READINESS_SYMBOL, {
    value: readiness,
    enumerable: false
  });
  return Object.freeze(handlers);
}

export async function dispatchValidatedJob(job, handlers) {
  const validated = validateJobDefinition({
    id: job.id,
    jobType: job.jobType,
    organizationId: job.organizationId,
    idempotencyKey: job.idempotencyKey,
    payload: job.payload,
    maxAttempts: job.maxAttempts,
    backoffBaseMs: job.backoffBaseMs,
    backoffMaxMs: job.backoffMaxMs,
    availableAtMs: job.availableAtMs
  });
  if (validated.payload.organizationId !== validated.organizationId) {
    throw new PermanentJobError("Cross-tenant payload mismatch.", "TENANT_MISMATCH");
  }
  const handler = handlers?.[validated.jobType];
  if (typeof handler !== "function") {
    throw new PermanentJobError(`No handler registered for ${validated.jobType}.`, "UNKNOWN_JOB_HANDLER");
  }
  return handler(validated);
}
