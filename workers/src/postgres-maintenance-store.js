import { normalizeUuid } from "./contracts.js";

const ATTACHMENT_STORAGE_DELETE_FAILED = "STORAGE_DELETE_FAILED";

function normalizePositiveInteger(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

/**
 * Worker maintenance store executing only least-privilege PostgreSQL functions
 * granted to `worksphere_worker` by migrations 0015 and 0016:
 *   - public.claim_attachment_cleanup(integer, integer)
 *   - public.complete_attachment_cleanup(uuid, uuid)
 *   - public.retry_attachment_cleanup(uuid, uuid, text)
 *   - worksphere_rate_limit.prune_expired_rate_limits(integer)
 */
export class PostgresMaintenanceStore {
  constructor({
    pool,
    attachmentCleanupLimit = 25,
    attachmentLeaseSeconds = 300,
    rateLimitPruneBatchSize = 250
  } = {}) {
    if (!pool || typeof pool.query !== "function") {
      throw new TypeError("A PostgreSQL-compatible pool with query() is required.");
    }
    this._pool = pool;
    this._attachmentCleanupLimit = normalizePositiveInteger(
      attachmentCleanupLimit,
      "attachmentCleanupLimit",
      1,
      100
    );
    this._attachmentLeaseSeconds = normalizePositiveInteger(
      attachmentLeaseSeconds,
      "attachmentLeaseSeconds",
      30,
      3600
    );
    this._rateLimitPruneBatchSize = normalizePositiveInteger(
      rateLimitPruneBatchSize,
      "rateLimitPruneBatchSize",
      1,
      1000
    );
  }

  async pruneExpiredRateLimits({ batchSize = this._rateLimitPruneBatchSize } = {}) {
    const safeBatchSize = normalizePositiveInteger(
      batchSize,
      "rateLimitPruneBatchSize",
      1,
      1000
    );
    const result = await this._pool.query(
      "SELECT worksphere_rate_limit.prune_expired_rate_limits($1) AS deleted_count",
      [safeBatchSize]
    );
    const rawCount = result.rows?.[0]?.deleted_count ?? 0;
    const deletedCount = Number(rawCount);
    if (!Number.isInteger(deletedCount) || deletedCount < 0) {
      throw new TypeError("Rate-limit prune function returned an invalid count.");
    }
    return { deletedCount };
  }

  async processAttachmentCleanupBatch({
    storage = null,
    limit = this._attachmentCleanupLimit,
    leaseSeconds = this._attachmentLeaseSeconds
  } = {}) {
    const safeLimit = normalizePositiveInteger(limit, "attachmentCleanupLimit", 1, 100);
    const safeLeaseSeconds = normalizePositiveInteger(leaseSeconds, "attachmentLeaseSeconds", 30, 3600);

    // Fail closed when no real storage deletion adapter is provisioned.
    if (!storage || typeof storage.delete !== "function") {
      return {
        configured: false,
        claimed: 0,
        completed: 0,
        retryScheduled: 0,
        leaseLost: 0
      };
    }

    const claimedResult = await this._pool.query(
      "SELECT * FROM public.claim_attachment_cleanup($1, $2)",
      [safeLimit, safeLeaseSeconds]
    );
    if (!Array.isArray(claimedResult.rows)) {
      throw new TypeError("Attachment cleanup claim function did not return a row array.");
    }

    const summary = {
      configured: true,
      claimed: claimedResult.rows.length,
      completed: 0,
      retryScheduled: 0,
      leaseLost: 0,
      retryFailed: 0
    };

    for (const row of claimedResult.rows) {
      const attachmentId = normalizeUuid(row?.attachment_id, "attachment_id");
      const claimToken = normalizeUuid(row?.claim_token, "claim_token");
      const storageKey = typeof row?.storage_key === "string" ? row.storage_key.trim() : "";

      let deleted = false;
      if (storageKey) {
        try {
          deleted = (await storage.delete(storageKey)) === true;
        } catch {
          deleted = false;
        }
      }

      if (deleted) {
        try {
          const completeResult = await this._pool.query(
            "SELECT public.complete_attachment_cleanup($1, $2) AS completed",
            [attachmentId, claimToken]
          );
          if (completeResult.rows?.[0]?.completed === true) {
            summary.completed += 1;
          } else {
            summary.leaseLost += 1;
          }
          continue;
        } catch {
          // Storage delete is idempotent; fall through to schedule retry on completion uncertainty.
        }
      }

      try {
        const retryResult = await this._pool.query(
          "SELECT public.retry_attachment_cleanup($1, $2, $3) AS scheduled",
          [attachmentId, claimToken, ATTACHMENT_STORAGE_DELETE_FAILED]
        );
        if (retryResult.rows?.[0]?.scheduled === true) {
          summary.retryScheduled += 1;
        } else {
          summary.leaseLost += 1;
        }
      } catch {
        // Lease expires automatically; isolate per-item failure so remaining claimed rows proceed.
        summary.retryFailed += 1;
      }
    }

    return summary;
  }

  async close() {
    if (typeof this._pool.end === "function") {
      await this._pool.end();
    }
  }
}
