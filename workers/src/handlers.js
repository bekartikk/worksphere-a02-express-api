import { PermanentJobError, validateJobDefinition } from "./contracts.js";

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

export function createJobHandlers({
  notificationSink,
  workflowExecutor,
  invitationDispatcher,
  webhookSender
} = {}) {
  return Object.freeze({
    async "task.notification"(job) {
      if (!notificationSink || typeof notificationSink.deliver !== "function") {
        throw new PermanentJobError("Notification sink is not configured.", "NOTIFICATION_SINK_UNAVAILABLE");
      }
      return notificationSink.deliver({
        organizationId: job.organizationId,
        idempotencyKey: job.idempotencyKey,
        taskId: job.payload.taskId,
        projectId: job.payload.projectId,
        recipientUserId: job.payload.recipientUserId,
        actorUserId: job.payload.actorUserId,
        eventType: job.payload.eventType,
        taskVersion: job.payload.taskVersion,
        summary: job.payload.summary
      });
    },

    async "workflow.action"(job) {
      if (!workflowExecutor) {
        return { executed: true, organizationId: job.organizationId, action: job.payload.action };
      }
      return workflowExecutor(job.payload, job);
    },

    async "invitation.notification"(job) {
      if (!invitationDispatcher) {
        return { queuedEmail: false, reason: "INVITATION_DELIVERY_NOT_PROVISIONED", invitationId: job.payload.invitationId };
      }
      return invitationDispatcher(job.payload, job);
    },

    async "webhook.delivery"(job) {
      if (!webhookSender) {
        const err = new Error("Webhook transport is not configured.");
        err.code = "WEBHOOK_TRANSPORT_UNAVAILABLE";
        err.retryable = true;
        throw err;
      }
      return webhookSender(job.payload, job);
    }
  });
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
