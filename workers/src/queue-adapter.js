import { validateJobDefinition } from "./contracts.js";
import { decideFailureDisposition } from "./retry.js";

/**
 * Abstract QueueAdapter contract for production vs isolated test execution.
 *
 * Production deployments MUST supply a shared Redis/BullMQ adapter (or PostgreSQL
 * outbox-backed durable store) implementing:
 *   enqueue(definition) -> { job, deduplicated }
 *   claimNext({ nowMs }) -> job | null
 *   markCompleted(jobId, result)
 *   markFailed(jobId, error, { nowMs, jitterRatio }) -> disposition
 *   releaseClaim(jobId)  (used during graceful shutdown before completion)
 *   reclaimStaleClaims({ leaseMs, nowMs }) -> reclaimed entries
 *   listDeadLetters(organizationId)
 *   getJob(jobId)
 *   close()
 */

export const BULLMQ_PRODUCTION_REQUIREMENTS = Object.freeze({
  redis: "Redis 7+ persistent instance with appendonly persistence (shared across workers)",
  packages: ["bullmq", "ioredis"],
  bullmqDefaultJobOptions: Object.freeze({
    attempts: 5,
    backoff: Object.freeze({ type: "exponential", delay: 1000 }),
    removeOnComplete: 1000,
    removeOnFail: false
  }),
  deadLetterPolicy: "Retain exhausted jobs (removeOnFail: false) with explicit dead_lettered transition"
});

/**
 * Isolated single-process in-memory QueueAdapter for DB-free unit and integration tests ONLY.
 * WARNING: Not durable across restarts or shared across worker processes.
 */
export class InMemoryQueueAdapter {
  constructor({ nowFn = Date.now, jitterRatio = 0, randomFn = Math.random } = {}) {
    this._nowFn = nowFn;
    this._jitterRatio = jitterRatio;
    this._randomFn = randomFn;
    this._jobs = new Map();
    this._idempotencyIndex = new Map(); // `${organizationId}:${idempotencyKey}` -> jobId
    this._deadLetters = [];
  }

  _dedupKey(organizationId, idempotencyKey) {
    return `${organizationId}:${idempotencyKey}`;
  }

  enqueue(input) {
    const nowMs = this._nowFn();
    const def = validateJobDefinition(input, { nowMs });
    const dedupKey = this._dedupKey(def.organizationId, def.idempotencyKey);
    const existingId = this._idempotencyIndex.get(dedupKey);
    if (existingId && this._jobs.has(existingId)) {
      return { job: this._jobs.get(existingId), deduplicated: true };
    }

    const record = {
      ...def,
      state: "queued",
      attemptCount: 0,
      lastErrorCode: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      claimedAtMs: null,
      completedAtMs: null,
      deadLetteredAtMs: null
    };
    this._jobs.set(record.id, record);
    this._idempotencyIndex.set(dedupKey, record.id);
    return { job: record, deduplicated: false };
  }

  claimNext({ nowMs = this._nowFn() } = {}) {
    let selected = null;
    for (const job of this._jobs.values()) {
      if (job.state !== "queued") continue;
      if (job.availableAtMs > nowMs) continue;
      if (!selected || job.availableAtMs < selected.availableAtMs || job.createdAtMs < selected.createdAtMs) {
        selected = job;
      }
    }
    if (!selected) return null;
    selected.state = "processing";
    selected.attemptCount += 1;
    selected.claimedAtMs = nowMs;
    selected.updatedAtMs = nowMs;
    return { ...selected };
  }

  markCompleted(jobId) {
    const job = this._jobs.get(jobId);
    if (!job || job.state !== "processing") return null;
    const nowMs = this._nowFn();
    job.state = "completed";
    job.claimedAtMs = null;
    job.completedAtMs = nowMs;
    job.updatedAtMs = nowMs;
    return { ...job };
  }

  markFailed(jobId, error) {
    const job = this._jobs.get(jobId);
    if (!job || job.state !== "processing") return null;
    const nowMs = this._nowFn();
    const disposition = decideFailureDisposition(job, error, {
      nowMs,
      jitterRatio: this._jitterRatio,
      randomFn: this._randomFn
    });
    job.lastErrorCode = disposition.errorCode;
    job.claimedAtMs = null;
    job.updatedAtMs = nowMs;
    if (disposition.state === "dead_lettered") {
      job.state = "dead_lettered";
      job.deadLetteredAtMs = nowMs;
      this._deadLetters.push({ ...job });
    } else {
      job.state = "queued";
      job.availableAtMs = disposition.nextRunAtMs;
    }
    return { job: { ...job }, disposition };
  }

  releaseClaim(jobId) {
    const job = this._jobs.get(jobId);
    if (!job || job.state !== "processing") return false;
    job.state = "queued";
    job.claimedAtMs = null;
    job.attemptCount = Math.max(0, job.attemptCount - 1);
    job.updatedAtMs = this._nowFn();
    return true;
  }

  reclaimStaleClaims({ leaseMs = 30_000, nowMs = this._nowFn() } = {}) {
    if (!Number.isFinite(leaseMs) || leaseMs < 1) {
      throw new RangeError("leaseMs must be a positive number.");
    }
    const reclaimed = [];
    for (const job of this._jobs.values()) {
      if (job.state !== "processing" || typeof job.claimedAtMs !== "number") continue;
      if (nowMs - job.claimedAtMs < leaseMs) continue;
      const disposition = decideFailureDisposition(
        job,
        { code: "LEASE_EXPIRED", retryable: true },
        { nowMs, jitterRatio: this._jitterRatio, randomFn: this._randomFn }
      );
      job.lastErrorCode = disposition.errorCode;
      job.claimedAtMs = null;
      job.updatedAtMs = nowMs;
      if (disposition.state === "dead_lettered") {
        job.state = "dead_lettered";
        job.deadLetteredAtMs = nowMs;
        this._deadLetters.push({ ...job });
      } else {
        job.state = "queued";
        job.availableAtMs = disposition.nextRunAtMs;
      }
      reclaimed.push({ jobId: job.id, state: job.state, disposition });
    }
    return reclaimed;
  }

  getJob(jobId) {
    const job = this._jobs.get(jobId);
    return job ? { ...job } : null;
  }

  listDeadLetters(organizationId) {
    return this._deadLetters
      .filter((entry) => !organizationId || entry.organizationId === organizationId.toLowerCase())
      .map((entry) => ({ ...entry }));
  }

  close() {}
}
