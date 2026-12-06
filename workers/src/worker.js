import { sanitizeLogRecord } from "./contracts.js";
import { dispatchValidatedJob } from "./handlers.js";

export class WorkerRunner {
  constructor({
    queueAdapter,
    handlers,
    logger = () => {},
    nowFn = Date.now,
    pollIntervalMs = 50
  }) {
    if (!queueAdapter) throw new TypeError("queueAdapter is required.");
    if (!handlers) throw new TypeError("handlers are required.");
    this._queue = queueAdapter;
    this._handlers = handlers;
    this._logger = logger;
    this._nowFn = nowFn;
    this._pollIntervalMs = pollIntervalMs;
    this._shuttingDown = false;
    this._inFlight = new Map(); // jobId -> Promise
    this._timer = null;
  }

  _log(level, event, details) {
    try {
      this._logger(sanitizeLogRecord({ level, event, ...details }));
    } catch {
      // Structured logging must never crash worker loops.
    }
  }

  async processOne() {
    if (this._shuttingDown) return null;
    const job = this._queue.claimNext({ nowMs: this._nowFn() });
    if (!job) return null;

    const workPromise = (async () => {
      this._log("info", "job.processing", {
        jobId: job.id,
        jobType: job.jobType,
        organizationId: job.organizationId,
        idempotencyKey: job.idempotencyKey,
        state: "processing",
        attempt: job.attemptCount,
        maxAttempts: job.maxAttempts
      });
      try {
        const result = await dispatchValidatedJob(job, this._handlers);
        if (this._queue.getJob?.(job.id)?.state !== "processing") {
          return { status: "released", job: this._queue.getJob?.(job.id) ?? null };
        }
        const completed = this._queue.markCompleted(job.id, result);
        this._log("info", "job.completed", {
          jobId: job.id,
          jobType: job.jobType,
          organizationId: job.organizationId,
          idempotencyKey: job.idempotencyKey,
          state: completed?.state ?? "completed",
          attempt: job.attemptCount,
          maxAttempts: job.maxAttempts
        });
        return { status: "completed", job: completed, result };
      } catch (error) {
        if (this._queue.getJob?.(job.id)?.state !== "processing") {
          return { status: "released", job: this._queue.getJob?.(job.id) ?? null };
        }
        const failed = this._queue.markFailed(job.id, error);
        const disposition = failed?.disposition;
        this._log(disposition?.state === "dead_lettered" ? "error" : "warn", "job.failed", {
          jobId: job.id,
          jobType: job.jobType,
          organizationId: job.organizationId,
          idempotencyKey: job.idempotencyKey,
          state: disposition?.state ?? "failed",
          attempt: job.attemptCount,
          maxAttempts: job.maxAttempts,
          nextRunAtMs: disposition?.nextRunAtMs ?? undefined,
          errorCode: disposition?.errorCode ?? "JOB_EXECUTION_FAILED"
        });
        return { status: disposition?.state ?? "failed", job: failed?.job ?? null, disposition };
      }
    })();

    this._inFlight.set(job.id, workPromise);
    try {
      return await workPromise;
    } finally {
      this._inFlight.delete(job.id);
    }
  }

  async drain({ maxSteps = 100 } = {}) {
    const outcomes = [];
    for (let i = 0; i < maxSteps && !this._shuttingDown; i++) {
      const outcome = await this.processOne();
      if (!outcome) break;
      outcomes.push(outcome);
    }
    return outcomes;
  }

  start() {
    if (this._timer || this._shuttingDown) return;
    this._timer = setInterval(() => {
      void this.processOne();
    }, this._pollIntervalMs);
    this._timer.unref?.();
  }

  async shutdown({ timeoutMs = 5000 } = {}) {
    this._shuttingDown = true;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    let timedOut = false;
    if (this._inFlight.size > 0) {
      let timerId;
      await Promise.race([
        Promise.allSettled([...this._inFlight.values()]),
        new Promise((resolve) => {
          timerId = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        })
      ]);
      if (timerId) clearTimeout(timerId);
    }
    const pendingJobIds = [...this._inFlight.keys()];
    if (timedOut && pendingJobIds.length > 0) {
      this._log("warn", "worker.shutdown_timeout", {
        state: "draining",
        pendingCount: pendingJobIds.length
      });
      return { drained: false, timedOut: true, releasedJobIds: [], pendingJobIds };
    }
    this._queue.close?.();
    this._log("info", "worker.shutdown", { state: "stopped", timedOut: false, releasedCount: 0 });
    return { drained: true, timedOut: false, releasedJobIds: [], pendingJobIds: [] };
  }
}
