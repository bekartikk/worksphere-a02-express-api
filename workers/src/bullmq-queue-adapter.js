import { createHash } from "node:crypto";
import { Queue, UnrecoverableError, Worker } from "bullmq";
import Redis from "ioredis";
import { JobValidationError, PermanentJobError, sanitizeLogRecord, normalizeIdempotencyKey, normalizeUuid, validateJobDefinition } from "./contracts.js";
import { dispatchValidatedJob } from "./handlers.js";
import { BULLMQ_PRODUCTION_REQUIREMENTS } from "./queue-adapter.js";

const DEFAULT_QUEUE_NAME = "worksphere-jobs";
const BULLMQ_JOB_ID_PREFIX = "ws_job_";

export function createBullMqJobId(organizationId, idempotencyKey) {
  const canonicalOrgId = normalizeUuid(organizationId, "organizationId");
  const canonicalKey = normalizeIdempotencyKey(idempotencyKey);
  const digest = createHash("sha256")
    .update(JSON.stringify([canonicalOrgId, canonicalKey]), "utf8")
    .digest("hex");
  return `${BULLMQ_JOB_ID_PREFIX}${digest}`;
}

export class BullMqQueueAdapter {
  constructor({
    queue,
    connection = null,
    queueName = DEFAULT_QUEUE_NAME,
    nowFn = Date.now
  } = {}) {
    if (!queue || typeof queue.add !== "function" || typeof queue.close !== "function") {
      throw new TypeError("A BullMQ Queue instance with add() and close() is required.");
    }
    this._queue = queue;
    this._connection = connection;
    this._queueName = queueName;
    this._nowFn = nowFn;
  }

  static async fromRedisUrl(
    redisUrl,
    {
      queueName = DEFAULT_QUEUE_NAME,
      RedisClass = Redis,
      QueueClass = Queue,
      nowFn = Date.now
    } = {}
  ) {
    if (typeof redisUrl !== "string" || !/^rediss?:\/\//i.test(redisUrl)) {
      throw new TypeError("A valid redis:// or rediss:// URL is required for BullMqQueueAdapter.");
    }
    const connection = new RedisClass(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: true
    });
    const queue = new QueueClass(queueName, {
      connection,
      defaultJobOptions: {
        attempts: BULLMQ_PRODUCTION_REQUIREMENTS.bullmqDefaultJobOptions.attempts,
        backoff: { ...BULLMQ_PRODUCTION_REQUIREMENTS.bullmqDefaultJobOptions.backoff },
        removeOnComplete: BULLMQ_PRODUCTION_REQUIREMENTS.bullmqDefaultJobOptions.removeOnComplete,
        removeOnFail: BULLMQ_PRODUCTION_REQUIREMENTS.bullmqDefaultJobOptions.removeOnFail
      }
    });
    connection.on?.("error", () => {});
    queue.on?.("error", () => {});
    return new BullMqQueueAdapter({ queue, connection, queueName, nowFn });
  }

  async enqueue(input) {
    const nowMs = this._nowFn();
    const def = validateJobDefinition(input, { nowMs });
    const jobId = createBullMqJobId(def.organizationId, def.idempotencyKey);
    const existing = typeof this._queue.getJob === "function" ? await this._queue.getJob(jobId) : null;
    if (existing) {
      return {
        job: { ...def, id: existing.id ?? jobId, state: "queued" },
        deduplicated: true
      };
    }

    const delay = Math.max(0, def.availableAtMs - nowMs);
    const added = await this._queue.add(def.jobType, def, {
      jobId,
      delay,
      attempts: def.maxAttempts,
      backoff: { ...BULLMQ_PRODUCTION_REQUIREMENTS.bullmqDefaultJobOptions.backoff },
      removeOnComplete: BULLMQ_PRODUCTION_REQUIREMENTS.bullmqDefaultJobOptions.removeOnComplete,
      removeOnFail: BULLMQ_PRODUCTION_REQUIREMENTS.bullmqDefaultJobOptions.removeOnFail
    });
    return {
      job: { ...def, id: added?.id ?? jobId, state: "queued" },
      deduplicated: false
    };
  }

  async getJob(jobId) {
    if (typeof this._queue.getJob !== "function") return null;
    const job = await this._queue.getJob(jobId);
    if (!job) return null;
    return {
      id: job.id,
      name: job.name,
      data: job.data,
      attemptsMade: job.attemptsMade ?? 0
    };
  }

  async listDeadLetters(organizationId) {
    if (typeof this._queue.getFailed !== "function") return [];
    const failed = await this._queue.getFailed(0, 100);
    return failed
      .filter((job) => job?.data?.organizationId === organizationId)
      .map((job) => ({
        id: job.id,
        jobType: job.data?.jobType ?? job.name,
        organizationId: job.data?.organizationId,
        idempotencyKey: job.data?.idempotencyKey,
        state: "dead_lettered",
        failedReason: job.failedReason ?? "JOB_EXECUTION_FAILED"
      }));
  }

  async close() {
    await this._queue.close();
    if (this._connection) {
      if (typeof this._connection.quit === "function") {
        await this._connection.quit().catch(() => {
          this._connection.disconnect?.();
        });
      } else if (typeof this._connection.disconnect === "function") {
        this._connection.disconnect();
      }
    }
  }
}

export function createBullMqWorker(
  redisUrl,
  {
    queueName = DEFAULT_QUEUE_NAME,
    handlers,
    concurrency = 5,
    RedisClass = Redis,
    WorkerClass = Worker,
    logger = () => {}
  } = {}
) {
  if (typeof redisUrl !== "string" || !/^rediss?:\/\//i.test(redisUrl)) {
    throw new TypeError("A valid redis:// or rediss:// URL is required for createBullMqWorker.");
  }
  if (!handlers) {
    throw new TypeError("handlers are required for createBullMqWorker.");
  }
  const connection = new RedisClass(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: true
  });
  const worker = new WorkerClass(
    queueName,
    async (bullJob) => {
      try {
        return await dispatchValidatedJob(bullJob.data, handlers);
      } catch (error) {
        if (error instanceof JobValidationError || error instanceof PermanentJobError || error?.retryable === false) {
          const unrecoverable = new UnrecoverableError(error.message || "Permanent background job failure.");
          unrecoverable.code = error.code ?? "PERMANENT_JOB_FAILURE";
          throw unrecoverable;
        }
        throw error;
      }
    },
    { connection, concurrency }
  );
  connection.on?.("error", () => {});
  worker.on?.("error", (error) => {
    try {
      logger(sanitizeLogRecord({
        level: "error",
        event: "bullmq.worker.error",
        errorCode: error?.code ?? "BULLMQ_WORKER_ERROR"
      }));
    } catch {
      // Structured logging must never crash worker listeners.
    }
  });
  worker.on?.("failed", (bullJob, error) => {
    try {
      logger(sanitizeLogRecord({
        level: "warn",
        event: "bullmq.job.failed",
        jobId: bullJob?.id,
        jobType: bullJob?.data?.jobType ?? bullJob?.name,
        organizationId: bullJob?.data?.organizationId,
        errorCode: error?.code ?? "JOB_EXECUTION_FAILED"
      }));
    } catch {
      // Structured logging must never crash worker listeners.
    }
  });
  return {
    worker,
    connection,
    async close() {
      await worker.close();
      if (typeof connection.quit === "function") {
        await connection.quit().catch(() => {
          connection.disconnect?.();
        });
      } else if (typeof connection.disconnect === "function") {
        connection.disconnect();
      }
    }
  };
}
