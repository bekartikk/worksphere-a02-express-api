import { sanitizeLogRecord } from "./contracts.js";

export class OutboxWorkerService {
  constructor({
    outboxBridge,
    workerRunner,
    queueAdapter,
    bullmqWorker = null,
    maintenanceStore = null,
    attachmentStorage = null,
    batchLimit = 25,
    maxDrainSteps = 100,
    pollIntervalMs = 1000,
    leaseMs = 60_000,
    nowFn = Date.now,
    logger = () => {},
    readiness = null
  } = {}) {
    if (!outboxBridge || typeof outboxBridge.forwardBatch !== "function") {
      throw new TypeError("outboxBridge with forwardBatch() is required.");
    }
    if (!workerRunner || typeof workerRunner.drain !== "function" || typeof workerRunner.shutdown !== "function") {
      throw new TypeError("workerRunner with drain() and shutdown() is required.");
    }
    if (!queueAdapter) {
      throw new TypeError("queueAdapter is required.");
    }
    if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 500) {
      throw new RangeError("batchLimit must be an integer between 1 and 500.");
    }
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 60_000) {
      throw new RangeError("pollIntervalMs must be an integer between 10 and 60000.");
    }
    this._outboxBridge = outboxBridge;
    this._workerRunner = workerRunner;
    this._queueAdapter = queueAdapter;
    this._bullmqWorker = bullmqWorker;
    this._maintenanceStore = maintenanceStore;
    this._attachmentStorage = attachmentStorage;
    this._batchLimit = batchLimit;
    this._maxDrainSteps = maxDrainSteps;
    this._pollIntervalMs = pollIntervalMs;
    this._leaseMs = leaseMs;
    this._nowFn = nowFn;
    this._logger = logger;
    this._readiness = readiness;
    this._shuttingDown = false;
    this._activeCycle = null;
    this._timer = null;
  }

  _log(level, event, details = {}) {
    try {
      this._logger(sanitizeLogRecord({ level, event, ...details }));
    } catch {
      // Structured logging must never crash worker cycles.
    }
  }

  getReadiness() {
    if (typeof this._readiness === "function") {
      return this._readiness();
    }
    return Object.freeze({
      shuttingDown: this._shuttingDown,
      outboxStoreConfigured: Boolean(this._outboxBridge),
      queueAdapterConfigured: Boolean(this._queueAdapter)
    });
  }

  getMaintenanceReadiness() {
    return Object.freeze({
      rateLimitPruneConfigured: Boolean(
        this._maintenanceStore && typeof this._maintenanceStore.pruneExpiredRateLimits === "function"
      ),
      attachmentCleanupConfigured: Boolean(
        this._maintenanceStore &&
          typeof this._maintenanceStore.processAttachmentCleanupBatch === "function" &&
          this._attachmentStorage &&
          typeof this._attachmentStorage.delete === "function"
      )
    });
  }

  async runCycle() {
    if (this._shuttingDown) {
      return { skipped: true, reclaimed: 0, forwarded: [], processed: [] };
    }
    if (this._activeCycle) {
      return this._activeCycle;
    }

    this._activeCycle = (async () => {
      let reclaimed = [];
      if (typeof this._queueAdapter.reclaimStaleClaims === "function") {
        reclaimed = await this._queueAdapter.reclaimStaleClaims({
          leaseMs: this._leaseMs,
          nowMs: this._nowFn()
        });
      }
      const forwarded = await this._outboxBridge.forwardBatch({ limit: this._batchLimit });
      const processed = typeof this._queueAdapter.claimNext === "function"
        ? await this._workerRunner.drain({ maxSteps: this._maxDrainSteps })
        : [];
      let maintenance = {
        rateLimitPrunedCount: null,
        attachmentCleanup: null
      };
      if (this._maintenanceStore && typeof this._maintenanceStore.pruneExpiredRateLimits === "function") {
        try {
          const pruned = await this._maintenanceStore.pruneExpiredRateLimits();
          maintenance.rateLimitPrunedCount = pruned?.deletedCount ?? 0;
        } catch (error) {
          this._log("warn", "maintenance.rate_limit_prune.failed", {
            errorCode: error?.code ?? "RATE_LIMIT_PRUNE_FAILED"
          });
        }
      }
      if (
        this._maintenanceStore &&
        typeof this._maintenanceStore.processAttachmentCleanupBatch === "function" &&
        this._attachmentStorage &&
        typeof this._attachmentStorage.delete === "function"
      ) {
        try {
          maintenance.attachmentCleanup = await this._maintenanceStore.processAttachmentCleanupBatch({
            storage: this._attachmentStorage
          });
        } catch (error) {
          this._log("warn", "maintenance.attachment_cleanup.failed", {
            errorCode: error?.code ?? "ATTACHMENT_CLEANUP_FAILED"
          });
        }
      }
      this._log("info", "outbox.cycle.completed", {
        reclaimedCount: Array.isArray(reclaimed) ? reclaimed.length : 0,
        forwardedCount: forwarded.length,
        processedCount: processed.length
      });
      return {
        skipped: false,
        reclaimed: Array.isArray(reclaimed) ? reclaimed.length : 0,
        forwarded,
        processed,
        maintenance
      };
    })();

    try {
      return await this._activeCycle;
    } finally {
      this._activeCycle = null;
    }
  }

  start() {
    if (this._shuttingDown || this._timer) return;
    const scheduleNext = () => {
      if (this._shuttingDown) return;
      this._timer = setTimeout(async () => {
        this._timer = null;
        try {
          await this.runCycle();
        } catch (error) {
          this._log("error", "outbox.cycle.failed", {
            errorCode: error?.code ?? "OUTBOX_CYCLE_FAILED"
          });
        }
        scheduleNext();
      }, this._pollIntervalMs);
      this._timer.unref?.();
    };
    scheduleNext();
  }

  async shutdown({ timeoutMs = 5000 } = {}) {
    this._shuttingDown = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._activeCycle) {
      await Promise.race([
        this._activeCycle.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, timeoutMs))
      ]);
    }
    const runnerShutdown = await this._workerRunner.shutdown({ timeoutMs });
    try {
      if (typeof this._bullmqWorker?.close === "function") {
        await this._bullmqWorker.close();
      }
      if (runnerShutdown?.timedOut && typeof this._queueAdapter?.close === "function") {
        await this._queueAdapter.close().catch(() => {});
      }
    } finally {
      if (typeof this._outboxBridge?._store?.close === "function") {
        await this._outboxBridge._store.close().catch(() => {});
      }
      if (
        this._maintenanceStore &&
        this._maintenanceStore._pool !== this._outboxBridge?._store?._pool &&
        typeof this._maintenanceStore.close === "function"
      ) {
        await this._maintenanceStore.close().catch(() => {});
      }
    }
    return runnerShutdown;
  }
}
