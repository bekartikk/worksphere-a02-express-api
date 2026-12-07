import { normalizeUuid } from "./contracts.js";
import { computeBackoffDelayMs } from "./retry.js";

function normalizeErrorCode(value) {
  return typeof value === "string" && /^[A-Z0-9_]{2,64}$/.test(value)
    ? value
    : "OUTBOX_PROCESSING_FAILED";
}

function requireClaimToken(value) {
  return normalizeUuid(value, "claimToken");
}

function assertUpdated(result, operation) {
  if (result.rows?.[0]?.updated !== true) {
    const error = new Error(`Outbox claim was lost before ${operation}.`);
    error.code = "OUTBOX_CLAIM_LOST";
    error.retryable = false;
    throw error;
  }
}

function assertFunctionResult(result, operation) {
  const value = result.rows?.[0]?.result;
  if (value === "claim_lost") {
    const error = new Error(`Outbox claim was lost before ${operation}.`);
    error.code = "OUTBOX_CLAIM_LOST";
    error.retryable = false;
    throw error;
  }
  if (value !== "retry_scheduled" && value !== "dead_lettered") {
    throw new TypeError(`Outbox store returned an invalid result while ${operation}.`);
  }
  return value;
}

export class PostgresOutboxStore {
  constructor({
    pool,
    leaseSeconds = 60,
    retryBaseMs = 1000,
    retryMaxMs = 60_000
  } = {}) {
    if (!pool || typeof pool.query !== "function") {
      throw new TypeError("A PostgreSQL-compatible pool with query() is required.");
    }
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 5 || leaseSeconds > 3600) {
      throw new RangeError("leaseSeconds must be an integer between 5 and 3600.");
    }
    if (!Number.isFinite(retryBaseMs) || retryBaseMs < 1 ||
        !Number.isFinite(retryMaxMs) || retryMaxMs < retryBaseMs || retryMaxMs > 86_400_000) {
      throw new RangeError("Retry backoff bounds are invalid.");
    }
    this._pool = pool;
    this._leaseSeconds = leaseSeconds;
    this._retryBaseMs = retryBaseMs;
    this._retryMaxMs = retryMaxMs;
  }

  async claimBatch({ limit = 25 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new RangeError("claimBatch limit must be an integer between 1 and 500.");
    }
    const result = await this._pool.query(
      "SELECT * FROM public.claim_notification_outbox($1, $2)",
      [limit, this._leaseSeconds]
    );
    if (!Array.isArray(result.rows)) {
      throw new TypeError("PostgreSQL claim function did not return a row array.");
    }
    return result.rows;
  }

  async markForwarded(id, jobId, { claimToken } = {}) {
    const outboxId = normalizeUuid(id, "outboxId");
    const token = requireClaimToken(claimToken);
    if (typeof jobId !== "string" || !jobId.trim() || jobId.trim().length > 255) {
      throw new TypeError("A valid forwarded job identifier is required.");
    }
    const result = await this._pool.query(
      "SELECT public.mark_outbox_delivered($1, $2, $3) AS updated",
      [outboxId, token, jobId.trim()]
    );
    assertUpdated(result, "acknowledging delivery");
    return true;
  }

  async markFailed(id, errorCode, { retryable = true, claimToken, attemptCount = 1 } = {}) {
    const outboxId = normalizeUuid(id, "outboxId");
    const token = requireClaimToken(claimToken);
    const safeErrorCode = normalizeErrorCode(errorCode);
    if (!retryable) {
      return this.markPermanentFailure(outboxId, safeErrorCode, { claimToken: token });
    }
    const delayMs = computeBackoffDelayMs(attemptCount, {
      baseDelayMs: this._retryBaseMs,
      maxDelayMs: this._retryMaxMs
    });
    const result = await this._pool.query(
      "SELECT public.mark_outbox_retry($1, $2, $3, $4) AS result",
      [outboxId, token, safeErrorCode, delayMs]
    );
    return assertFunctionResult(result, "scheduling a retry");
  }

  async markPermanentFailure(id, errorCode, { claimToken } = {}) {
    const outboxId = normalizeUuid(id, "outboxId");
    const token = requireClaimToken(claimToken);
    const result = await this._pool.query(
      "SELECT public.mark_outbox_dead_letter($1, $2, $3) AS updated",
      [outboxId, token, normalizeErrorCode(errorCode)]
    );
    assertUpdated(result, "dead-lettering");
    return true;
  }

  async markAckError(id, errorCode, jobId, { claimToken } = {}) {
    const outboxId = normalizeUuid(id, "outboxId");
    const token = requireClaimToken(claimToken);
    const result = await this._pool.query(
      "SELECT public.mark_outbox_ack_error($1, $2, $3, $4) AS updated",
      [outboxId, token, typeof jobId === "string" ? jobId.trim() : null, normalizeErrorCode(errorCode)]
    );
    assertUpdated(result, "recording an acknowledgement error");
    return true;
  }

  async close() {
    if (typeof this._pool.end === "function") {
      await this._pool.end();
    }
  }
}
