import { randomUUID } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,255}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const SENSITIVE_KEY_PATTERN = /(password|secret|token|cookie|authorization|hmac|signing|credential|key_bytes|private)/i;

export const JOB_TYPES = Object.freeze([
  "task.notification",
  "workflow.action",
  "invitation.notification",
  "webhook.delivery"
]);

export const JOB_STATES = Object.freeze([
  "queued",
  "processing",
  "completed",
  "failed",
  "dead_lettered"
]);

export const NOTIFICATION_EVENT_TYPES = Object.freeze([
  "task.assigned",
  "task.status_changed",
  "task.comment_added",
  "workflow.activity"
]);

const JOB_TYPE_SET = new Set(JOB_TYPES);
const NOTIFICATION_EVENT_SET = new Set(NOTIFICATION_EVENT_TYPES);
const MEMBERSHIP_ROLE_SET = new Set(["owner", "admin", "manager", "member"]);

export class JobValidationError extends Error {
  constructor(message = "Background job payload is invalid.") {
    super(message);
    this.name = "JobValidationError";
    this.code = "INVALID_JOB_PAYLOAD";
    this.retryable = false;
  }
}

export class PermanentJobError extends Error {
  constructor(message = "Background job failed permanently.", code = "PERMANENT_JOB_FAILURE") {
    super(message);
    this.name = "PermanentJobError";
    this.code = code;
    this.retryable = false;
  }
}

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertNoSensitiveKeys(value, depth = 0) {
  if (depth > 8) throw new JobValidationError("Payload nesting depth exceeded.");
  if (Array.isArray(value)) {
    for (const item of value) assertNoSensitiveKeys(item, depth + 1);
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      throw new JobValidationError(`Sensitive field "${key}" is not allowed inside background job payloads.`);
    }
    assertNoSensitiveKeys(entry, depth + 1);
  }
}

export function normalizeUuid(value, label = "identifier") {
  if (typeof value !== "string" || !UUID.test(value.trim())) {
    throw new JobValidationError(`Valid UUID is required for ${label}.`);
  }
  return value.trim().toLowerCase();
}

export function normalizeIdempotencyKey(value) {
  if (typeof value !== "string") throw new JobValidationError("Idempotency key must be a string.");
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || !IDEMPOTENCY_PATTERN.test(trimmed)) {
    throw new JobValidationError("Idempotency key must be 1..255 non-control visible characters.");
  }
  return trimmed;
}

function assertAllowedKeys(record, allowedKeys) {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) throw new JobValidationError(`Unexpected field "${key}".`);
  }
}

function validateTaskNotificationPayload(payload, organizationId) {
  assertAllowedKeys(payload, new Set(["organizationId", "taskId", "projectId", "recipientUserId", "actorUserId", "eventType", "taskVersion", "summary"]));
  const taskId = normalizeUuid(payload.taskId, "payload.taskId");
  const projectId = normalizeUuid(payload.projectId, "payload.projectId");
  const recipientUserId = normalizeUuid(payload.recipientUserId, "payload.recipientUserId");
  const actorUserId = payload.actorUserId === undefined || payload.actorUserId === null
    ? null
    : normalizeUuid(payload.actorUserId, "payload.actorUserId");
  if (typeof payload.eventType !== "string" || !NOTIFICATION_EVENT_SET.has(payload.eventType)) {
    throw new JobValidationError("Invalid notification eventType.");
  }
  if (!Number.isSafeInteger(payload.taskVersion) || payload.taskVersion < 1) {
    throw new JobValidationError("taskVersion must be a positive safe integer.");
  }
  const summary = payload.summary === undefined ? {} : payload.summary;
  if (!isPlainRecord(summary)) throw new JobValidationError("payload.summary must be an object.");
  return Object.freeze({
    organizationId,
    taskId,
    projectId,
    recipientUserId,
    actorUserId,
    eventType: payload.eventType,
    taskVersion: payload.taskVersion,
    summary
  });
}

function validateWorkflowActionPayload(payload, organizationId) {
  assertAllowedKeys(payload, new Set(["organizationId", "action", "resourceType", "resourceId", "triggeredByUserId", "metadata"]));
  const action = typeof payload.action === "string" ? payload.action.trim() : "";
  const resourceType = typeof payload.resourceType === "string" ? payload.resourceType.trim() : "";
  if (!action || action.length > 80 || !resourceType || resourceType.length > 60) {
    throw new JobValidationError("Workflow action and resourceType are required.");
  }
  const resourceId = normalizeUuid(payload.resourceId, "payload.resourceId");
  const triggeredByUserId = payload.triggeredByUserId === undefined || payload.triggeredByUserId === null
    ? null
    : normalizeUuid(payload.triggeredByUserId, "payload.triggeredByUserId");
  const metadata = payload.metadata === undefined ? {} : payload.metadata;
  if (!isPlainRecord(metadata)) throw new JobValidationError("Workflow metadata must be a plain object.");
  return Object.freeze({
    organizationId,
    action,
    resourceType,
    resourceId,
    triggeredByUserId,
    metadata
  });
}

function validateInvitationNotificationPayload(payload, organizationId) {
  assertAllowedKeys(payload, new Set(["organizationId", "invitationId", "recipientEmail", "invitedRole", "invitedByUserId"]));
  const invitationId = normalizeUuid(payload.invitationId, "payload.invitationId");
  const recipientEmail = typeof payload.recipientEmail === "string" ? payload.recipientEmail.trim().toLowerCase() : "";
  if (!recipientEmail || recipientEmail.length > 320 || !EMAIL_PATTERN.test(recipientEmail)) {
    throw new JobValidationError("Valid invitation recipientEmail is required.");
  }
  if (typeof payload.invitedRole !== "string" || !MEMBERSHIP_ROLE_SET.has(payload.invitedRole)) {
    throw new JobValidationError("Valid invitedRole is required.");
  }
  const invitedByUserId = normalizeUuid(payload.invitedByUserId, "payload.invitedByUserId");
  return Object.freeze({
    organizationId,
    invitationId,
    recipientEmail,
    invitedRole: payload.invitedRole,
    invitedByUserId
  });
}

function validateWebhookDeliveryPayload(payload, organizationId) {
  assertAllowedKeys(payload, new Set(["organizationId", "webhookId", "deliveryId", "targetOrigin", "eventType", "body"]));
  const webhookId = normalizeUuid(payload.webhookId, "payload.webhookId");
  const deliveryId = normalizeUuid(payload.deliveryId, "payload.deliveryId");
  if (typeof payload.targetOrigin !== "string") throw new JobValidationError("Webhook targetOrigin must be a string.");
  let parsedOrigin;
  try {
    parsedOrigin = new URL(payload.targetOrigin);
  } catch {
    throw new JobValidationError("Webhook targetOrigin must be a valid URL.");
  }
  if (parsedOrigin.protocol !== "https:" || parsedOrigin.origin !== payload.targetOrigin ||
      parsedOrigin.username || parsedOrigin.password) {
    throw new JobValidationError("Webhook targetOrigin must be an exact HTTPS origin without credentials.");
  }
  const eventType = typeof payload.eventType === "string" ? payload.eventType.trim() : "";
  if (!eventType || eventType.length > 100) throw new JobValidationError("Valid webhook eventType is required.");
  const body = payload.body === undefined ? {} : payload.body;
  if (!isPlainRecord(body)) throw new JobValidationError("Webhook body must be a plain object.");
  return Object.freeze({
    organizationId,
    webhookId,
    deliveryId,
    targetOrigin: parsedOrigin.origin,
    eventType,
    body
  });
}

export function validateJobDefinition(input, { nowMs = Date.now() } = {}) {
  if (!isPlainRecord(input)) throw new JobValidationError("Job definition must be a plain object.");
  assertAllowedKeys(input, new Set([
    "id", "jobType", "organizationId", "idempotencyKey", "payload", "maxAttempts", "backoffBaseMs", "backoffMaxMs", "availableAtMs"
  ]));
  assertNoSensitiveKeys(input.payload);

  if (typeof input.jobType !== "string" || !JOB_TYPE_SET.has(input.jobType)) {
    throw new JobValidationError("Unsupported background job type.");
  }
  const organizationId = normalizeUuid(input.organizationId, "organizationId");
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  if (!isPlainRecord(input.payload)) throw new JobValidationError("Job payload must be a plain object.");
  if (input.payload.organizationId !== undefined &&
      normalizeUuid(input.payload.organizationId, "payload.organizationId") !== organizationId) {
    throw new JobValidationError("Job payload organizationId does not match job tenant boundary.");
  }

  let validatedPayload;
  switch (input.jobType) {
    case "task.notification":
      validatedPayload = validateTaskNotificationPayload(input.payload, organizationId);
      break;
    case "workflow.action":
      validatedPayload = validateWorkflowActionPayload(input.payload, organizationId);
      break;
    case "invitation.notification":
      validatedPayload = validateInvitationNotificationPayload(input.payload, organizationId);
      break;
    case "webhook.delivery":
      validatedPayload = validateWebhookDeliveryPayload(input.payload, organizationId);
      break;
  }

  const maxAttempts = input.maxAttempts ?? 5;
  const backoffBaseMs = input.backoffBaseMs ?? 1000;
  const backoffMaxMs = input.backoffMaxMs ?? 60_000;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new JobValidationError("maxAttempts must be an integer between 1 and 20.");
  }
  if (!Number.isInteger(backoffBaseMs) || backoffBaseMs < 1 || backoffBaseMs > 60_000 ||
      !Number.isInteger(backoffMaxMs) || backoffMaxMs < backoffBaseMs || backoffMaxMs > 3_600_000) {
    throw new JobValidationError("Invalid retry backoff configuration.");
  }
  const availableAtMs = input.availableAtMs ?? nowMs;
  if (!Number.isFinite(availableAtMs)) throw new JobValidationError("availableAtMs must be finite.");

  const id = input.id !== undefined ? normalizeUuid(input.id, "job id") : randomUUID();

  return Object.freeze({
    id,
    jobType: input.jobType,
    organizationId,
    idempotencyKey,
    payload: validatedPayload,
    maxAttempts,
    backoffBaseMs,
    backoffMaxMs,
    availableAtMs
  });
}

export function sanitizeLogRecord(entry = {}) {
  const safe = {
    timestamp: new Date().toISOString(),
    level: typeof entry.level === "string" ? entry.level : "info",
    event: typeof entry.event === "string" ? entry.event : "worker.event"
  };
  for (const field of ["jobId", "jobType", "organizationId", "state", "idempotencyKey", "attempt", "maxAttempts", "nextRunAtMs", "errorCode"]) {
    if (entry[field] !== undefined) safe[field] = entry[field];
  }
  return Object.freeze(safe);
}
