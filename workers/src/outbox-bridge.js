import { JobValidationError, normalizeIdempotencyKey, normalizeUuid, validateJobDefinition } from "./contracts.js";

/**
 * Production PostgreSQL notification_outbox boundary prerequisites (migration 0006):
 *   Migration 0006 revokes ALL privileges on public.notification_outbox from
 *   PUBLIC, worksphere_app, and worksphere_authn. Before live outbox polling can
 *   run, an approved future migration (e.g. 0010) and separate role provisioning
 *   must provide:
 *   1. A dedicated non-superuser login role `worksphere_worker` (NOINHERIT).
 *   2. Scoped EXECUTE on security-definer claim/ack/fail helpers (e.g.,
 *      claim_notification_outbox, mark_outbox_delivered, mark_outbox_retry) or
 *      strict worker RLS policies on public.notification_outbox without BYPASSRLS.
 */
export const OUTBOX_PRODUCTION_PREREQUISITES = Object.freeze({
  table: "public.notification_outbox",
  currentMigration: "0006_task_management.sql",
  currentAccess: "worksphere_migrator only (revoked from PUBLIC, worksphere_app, worksphere_authn)",
  requiredFutureMigration: "0010_worker_outbox_access.sql",
  requiredRole: "worksphere_worker"
});

export function outboxRowToJobDefinition(row) {
  if (!row || typeof row !== "object") {
    throw new JobValidationError("Outbox row must be an object.", "INVALID_OUTBOX_ROW");
  }
  const organizationId = normalizeUuid(row.organization_id ?? row.organizationId, "organization_id");
  const taskId = normalizeUuid(row.task_id ?? row.taskId, "task_id");
  const projectId = normalizeUuid(row.project_id ?? row.projectId, "project_id");
  const recipientUserId = normalizeUuid(row.recipient_user_id ?? row.recipientUserId, "recipient_user_id");
  const createdByUserId = normalizeUuid(row.created_by_user_id ?? row.createdByUserId, "created_by_user_id");
  const idempotencyKey = normalizeIdempotencyKey(row.idempotency_key ?? row.idempotencyKey);
  const eventType = row.event_type ?? row.eventType;
  const taskVersion = Number(row.task_version ?? row.taskVersion);
  const summary = row.event_data ?? row.eventData ?? {};

  return validateJobDefinition({
    jobType: "task.notification",
    organizationId,
    idempotencyKey,
    payload: {
      taskId,
      projectId,
      recipientUserId,
      actorUserId: createdByUserId,
      eventType,
      taskVersion,
      summary
    }
  });
}

export class OutboxBridge {
  constructor({ outboxStore, queueAdapter }) {
    if (
      !outboxStore ||
      typeof outboxStore.claimBatch !== "function" ||
      typeof outboxStore.markForwarded !== "function" ||
      typeof outboxStore.markFailed !== "function"
    ) {
      throw new TypeError("outboxStore with claimBatch, markForwarded, and markFailed is required.");
    }
    if (!queueAdapter || typeof queueAdapter.enqueue !== "function") {
      throw new TypeError("queueAdapter with enqueue is required.");
    }
    this._store = outboxStore;
    this._queue = queueAdapter;
  }

  async forwardBatch({ limit = 25 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new RangeError("OutboxBridge.forwardBatch limit must be an integer between 1 and 500.");
    }
    const rows = await this._store.claimBatch({ limit });
    if (!Array.isArray(rows)) {
      throw new TypeError("outboxStore.claimBatch must resolve to an array.");
    }

    const results = [];
    for (const row of rows) {
      let enqueued = null;
      try {
        const jobDef = outboxRowToJobDefinition(row);
        enqueued = await this._queue.enqueue(jobDef);
      } catch (error) {
        const errorCode = error?.code ?? "OUTBOX_FORWARD_FAILED";
        const permanent = error instanceof JobValidationError || error?.retryable === false;
        const attemptCount = Number.isInteger(row?.attempt_count) && row.attempt_count >= 1
          ? row.attempt_count
          : 1;
        let claimLost = false;
        let storeErrorCode = null;
        try {
          if (permanent && typeof this._store.markPermanentFailure === "function") {
            await this._store.markPermanentFailure(row?.id, errorCode, {
              claimToken: row?.claim_token,
              attemptCount
            });
          } else {
            await this._store.markFailed(row?.id, errorCode, {
              retryable: !permanent,
              claimToken: row?.claim_token,
              attemptCount
            });
          }
        } catch (storeError) {
          storeErrorCode = storeError?.code ?? "OUTBOX_FAILURE_RECORD_FAILED";
          claimLost = storeErrorCode === "OUTBOX_CLAIM_LOST";
        }
        results.push({
          outboxId: row?.id,
          status: claimLost ? "claim_lost" : permanent ? "dead_lettered" : "failed",
          retryable: !permanent,
          errorCode,
          ...(storeErrorCode ? { storeErrorCode } : {})
        });
        continue;
      }

      try {
        await this._store.markForwarded(row.id, enqueued.job.id, {
          claimToken: row.claim_token
        });
        results.push({
          outboxId: row.id,
          status: "forwarded",
          deduplicated: Boolean(enqueued.deduplicated),
          jobId: enqueued.job.id
        });
      } catch (ackError) {
        const errorCode = ackError?.code ?? "OUTBOX_ACK_FAILED";
        let ackErrorRecordCode = null;
        if (typeof this._store.markAckError === "function") {
          try {
            await this._store.markAckError(row.id, errorCode, enqueued.job.id, {
              claimToken: row.claim_token
            });
          } catch (recordError) {
            ackErrorRecordCode = recordError?.code ?? "OUTBOX_ACK_RECORD_FAILED";
          }
        }
        results.push({
          outboxId: row.id,
          status: "ack_failed",
          enqueued: true,
          deduplicated: Boolean(enqueued.deduplicated),
          jobId: enqueued.job.id,
          errorCode,
          ...(ackErrorRecordCode ? { ackErrorRecordCode } : {})
        });
      }
    }
    return results;
  }

  async drainOutbox({ batchSize = 25, maxBatches = 20 } = {}) {
    if (!Number.isInteger(maxBatches) || maxBatches < 1 || maxBatches > 1000) {
      throw new RangeError("maxBatches must be an integer between 1 and 1000.");
    }
    const allResults = [];
    for (let batch = 0; batch < maxBatches; batch++) {
      const batchResults = await this.forwardBatch({ limit: batchSize });
      if (batchResults.length === 0) break;
      allResults.push(...batchResults);
    }
    return allResults;
  }
}
