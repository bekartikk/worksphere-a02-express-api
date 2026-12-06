const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SENSITIVE_KEY_PATTERN = /(password|secret|token|cookie|authorization|hmac|signing|credential|key_bytes|private)/i;
const ALLOWED_EVENT_TYPES = new Set([
  "task.assigned",
  "task.status_changed",
  "task.comment_added",
  "workflow.activity"
]);

export class RealtimeEventValidationError extends Error {
  constructor(message = "Realtime event payload is invalid.") {
    super(message);
    this.name = "RealtimeEventValidationError";
    this.code = "INVALID_REALTIME_EVENT";
  }
}

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertNoSensitiveKeys(value, depth = 0) {
  if (depth > 6) throw new RealtimeEventValidationError("Realtime event summary depth exceeded.");
  if (Array.isArray(value)) {
    for (const item of value) assertNoSensitiveKeys(item, depth + 1);
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      throw new RealtimeEventValidationError(`Sensitive field "${key}" cannot be published to SSE.`);
    }
    assertNoSensitiveKeys(entry, depth + 1);
  }
}

function normalizeUuid(value, label) {
  if (typeof value !== "string" || !UUID.test(value.trim())) {
    throw new RealtimeEventValidationError(`Valid UUID is required for ${label}.`);
  }
  return value.trim().toLowerCase();
}

export function validateRealtimeEventInput(input) {
  if (!isPlainRecord(input)) throw new RealtimeEventValidationError();
  const organizationId = normalizeUuid(input.organizationId, "organizationId");
  const taskId = normalizeUuid(input.taskId, "taskId");
  const projectId = input.projectId ? normalizeUuid(input.projectId, "projectId") : null;
  const actorUserId = input.actorUserId ? normalizeUuid(input.actorUserId, "actorUserId") : null;
  const recipientUserId = input.recipientUserId ? normalizeUuid(input.recipientUserId, "recipientUserId") : null;

  if (typeof input.eventType !== "string" || !ALLOWED_EVENT_TYPES.has(input.eventType)) {
    throw new RealtimeEventValidationError("Unsupported realtime eventType.");
  }
  if (typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim() || input.idempotencyKey.length > 255) {
    throw new RealtimeEventValidationError("Valid idempotencyKey is required.");
  }
  if (input.taskVersion !== undefined && input.taskVersion !== null &&
      (!Number.isSafeInteger(input.taskVersion) || input.taskVersion < 1)) {
    throw new RealtimeEventValidationError("taskVersion must be a positive integer.");
  }
  const summary = input.summary === undefined ? {} : input.summary;
  if (!isPlainRecord(summary)) throw new RealtimeEventValidationError("summary must be a plain object.");
  assertNoSensitiveKeys(summary);

  return Object.freeze({
    organizationId,
    taskId,
    projectId,
    actorUserId,
    recipientUserId,
    eventType: input.eventType,
    taskVersion: input.taskVersion ?? null,
    idempotencyKey: input.idempotencyKey.trim(),
    summary: Object.freeze({ ...summary }),
    occurredAt: typeof input.occurredAt === "string" ? input.occurredAt : new Date().toISOString()
  });
}

export function formatSseFrame(event) {
  const safePayload = {
    id: event.id,
    organizationId: event.organizationId,
    eventType: event.eventType,
    taskId: event.taskId,
    projectId: event.projectId,
    taskVersion: event.taskVersion,
    actorUserId: event.actorUserId,
    recipientUserId: event.recipientUserId,
    occurredAt: event.occurredAt,
    summary: event.summary
  };
  return `id: ${event.id}\nevent: ${event.eventType}\ndata: ${JSON.stringify(safePayload)}\n\n`;
}

/**
 * Single-instance, strictly tenant-partitioned in-process SSE broker.
 *
 * Production horizontal scaling note: multi-instance deployments require a shared
 * Redis Pub/Sub + durable PostgreSQL outbox bridge so SSE streams on any API pod
 * receive committed events across all instances.
 */
export class TenantRealtimeBroker {
  constructor({ maxHistoryPerTenant = 200, maxSeenKeysPerTenant = 1000 } = {}) {
    this._maxHistoryPerTenant = maxHistoryPerTenant;
    this._maxSeenKeysPerTenant = maxSeenKeysPerTenant;
    this._tenants = new Map();
  }

  _tenantBucket(organizationId) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    let bucket = this._tenants.get(orgId);
    if (!bucket) {
      bucket = {
        nextSeq: 1,
        history: [],
        seenKeys: new Set(),
        subscribers: new Set()
      };
      this._tenants.set(orgId, bucket);
    }
    return bucket;
  }

  publish(input) {
    const validated = validateRealtimeEventInput(input);
    const bucket = this._tenantBucket(validated.organizationId);

    if (bucket.seenKeys.has(validated.idempotencyKey)) {
      return { published: false, duplicate: true, event: null };
    }

    if (bucket.seenKeys.size >= this._maxSeenKeysPerTenant) {
      const oldestKey = bucket.seenKeys.values().next().value;
      if (oldestKey !== undefined) bucket.seenKeys.delete(oldestKey);
    }
    bucket.seenKeys.add(validated.idempotencyKey);

    const seq = bucket.nextSeq++;
    const event = Object.freeze({
      id: `${validated.organizationId}:${seq}`,
      seq,
      ...validated
    });

    bucket.history.push(event);
    if (bucket.history.length > this._maxHistoryPerTenant) {
      bucket.history.shift();
    }

    for (const subscriber of [...bucket.subscribers]) {
      try {
        subscriber.send(event);
      } catch {
        bucket.subscribers.delete(subscriber);
      }
    }

    return { published: true, duplicate: false, event };
  }

  replaySince(organizationId, lastEventId) {
    if (typeof lastEventId !== "string" || !lastEventId.trim()) return [];
    const orgId = normalizeUuid(organizationId, "organizationId");
    const match = /^([0-9a-f-]{36}):(\d+)$/i.exec(lastEventId.trim());
    // Reject cross-tenant or malformed Last-Event-ID cursors with empty replay.
    if (!match || match[1].toLowerCase() !== orgId) return [];
    const afterSeq = Number(match[2]);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return [];
    const bucket = this._tenants.get(orgId);
    if (!bucket) return [];
    return bucket.history.filter((event) => event.seq > afterSeq);
  }

  subscribe(organizationId, handler, { onClose } = {}) {
    const bucket = this._tenantBucket(organizationId);
    const entry = { send: handler, close: typeof onClose === "function" ? onClose : null };
    bucket.subscribers.add(entry);
    return () => {
      bucket.subscribers.delete(entry);
    };
  }

  subscriberCount(organizationId) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    return this._tenants.get(orgId)?.subscribers.size ?? 0;
  }

  closeAll() {
    for (const bucket of this._tenants.values()) {
      for (const subscriber of [...bucket.subscribers]) {
        try {
          subscriber.close?.();
        } catch {
          // Ignore close callback errors on shutdown
        }
      }
      bucket.subscribers.clear();
    }
  }
}

export function publishTaskMutationEvents(broker, mutation) {
  if (!broker || !mutation?.task) return [];
  const { task, previousTask, actorId, kind } = mutation;
  const published = [];

  if (kind === "created") {
    if (task.assigneeUserId) {
      published.push(broker.publish({
        organizationId: task.organizationId,
        taskId: task.id,
        projectId: task.projectId,
        actorUserId: actorId,
        recipientUserId: task.assigneeUserId,
        eventType: "task.assigned",
        taskVersion: task.version,
        idempotencyKey: `task:${task.id}:v${task.version}:task.assigned:${task.assigneeUserId}`,
        summary: { status: task.status, priority: task.priority }
      }));
    }
    published.push(broker.publish({
      organizationId: task.organizationId,
      taskId: task.id,
      projectId: task.projectId,
      actorUserId: actorId,
      eventType: "workflow.activity",
      taskVersion: task.version,
      idempotencyKey: `task:${task.id}:v${task.version}:workflow.activity`,
      summary: { action: "task.created", status: task.status }
    }));
  } else if (kind === "updated") {
    if (task.assigneeUserId && task.assigneeUserId !== previousTask?.assigneeUserId) {
      published.push(broker.publish({
        organizationId: task.organizationId,
        taskId: task.id,
        projectId: task.projectId,
        actorUserId: actorId,
        recipientUserId: task.assigneeUserId,
        eventType: "task.assigned",
        taskVersion: task.version,
        idempotencyKey: `task:${task.id}:v${task.version}:task.assigned:${task.assigneeUserId}`,
        summary: { status: task.status, priority: task.priority }
      }));
    }
    if (task.status !== previousTask?.status && task.assigneeUserId) {
      published.push(broker.publish({
        organizationId: task.organizationId,
        taskId: task.id,
        projectId: task.projectId,
        actorUserId: actorId,
        recipientUserId: task.assigneeUserId,
        eventType: "task.status_changed",
        taskVersion: task.version,
        idempotencyKey: `task:${task.id}:v${task.version}:task.status_changed:${task.assigneeUserId}`,
        summary: { previousStatus: previousTask?.status ?? null, status: task.status }
      }));
    }
    published.push(broker.publish({
      organizationId: task.organizationId,
      taskId: task.id,
      projectId: task.projectId,
      actorUserId: actorId,
      eventType: "workflow.activity",
      taskVersion: task.version,
      idempotencyKey: `task:${task.id}:v${task.version}:workflow.activity`,
      summary: { action: "task.updated", status: task.status, priority: task.priority }
    }));
  }
  return published;
}
