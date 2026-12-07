import path from "node:path";
import { fileURLToPath } from "node:url";
import { BullMqQueueAdapter, createBullMqWorker } from "./bullmq-queue-adapter.js";
import { HANDLER_READINESS_SYMBOL, createJobHandlers, getHandlerReadiness } from "./handlers.js";
import { OutboxBridge } from "./outbox-bridge.js";
import { OutboxWorkerService } from "./outbox-runner.js";
import { PostgresMaintenanceStore } from "./postgres-maintenance-store.js";
import { PostgresOutboxStore } from "./postgres-outbox-store.js";
import { createVerifiedPostgresPoolOptions } from "./postgres-tls.js";
import { InMemoryQueueAdapter } from "./queue-adapter.js";
import { WorkerRunner } from "./worker.js";

const SUPPORTED_ENVS = new Set(["development", "test", "production"]);
const URL_SECRET_PATTERN = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const USERINFO_SECRET_PATTERN = /[^\s:@/]+:[^\s@/]+@[^\s]+/g;
const KV_SECRET_PATTERN = /\b(password|passwd|secret|token|hmac|authorization)\s*=\s*\S+/gi;

export function sanitizeWorkerErrorText(value) {
  return String(value ?? "Worker startup failed.")
    .replace(URL_SECRET_PATTERN, "<redacted-url>")
    .replace(USERINFO_SECRET_PATTERN, "<redacted-credentials>")
    .replace(KV_SECRET_PATTERN, "$1=<redacted>");
}

export class WorkerConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "WorkerConfigurationError";
  }
}

function parseIntegerSetting(rawValue, fallback, name, min, max) {
  if (rawValue === undefined || rawValue === "") return fallback;
  if (typeof rawValue !== "string" || !/^\d+$/.test(rawValue.trim())) {
    throw new WorkerConfigurationError(`${name} must be an integer between ${min} and ${max}.`);
  }
  const value = Number(rawValue.trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new WorkerConfigurationError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function loadWorkerRuntimeConfig(environ = process.env) {
  const env = String(environ.WORKSPHERE_WORKER_ENV ?? "").trim();
  if (!SUPPORTED_ENVS.has(env)) {
    throw new WorkerConfigurationError(
      "WORKSPHERE_WORKER_ENV must be explicitly set to development, test, or production."
    );
  }

  const allowInMemory = String(environ.WORKSPHERE_WORKER_ALLOW_INMEMORY ?? "").trim() === "1";
  if (allowInMemory && env !== "test") {
    throw new WorkerConfigurationError(
      "WORKSPHERE_WORKER_ALLOW_INMEMORY=1 is permitted only when WORKSPHERE_WORKER_ENV=test."
    );
  }

  const databaseUrl = String(environ.WORKSPHERE_WORKER_DATABASE_URL ?? "").trim() || null;
  const databaseCaCertPath = String(environ.WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH ?? "").trim() || null;
  const redisUrl = String(environ.WORKSPHERE_WORKER_REDIS_URL ?? "").trim() || null;

  if (databaseUrl && !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
    throw new WorkerConfigurationError("WORKSPHERE_WORKER_DATABASE_URL must use postgresql:// or postgres://.");
  }
  if (databaseCaCertPath && !path.isAbsolute(databaseCaCertPath)) {
    throw new WorkerConfigurationError(
      "WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH must be an absolute path."
    );
  }
  if (redisUrl && !/^rediss?:\/\//i.test(redisUrl)) {
    throw new WorkerConfigurationError("WORKSPHERE_WORKER_REDIS_URL must use redis:// or rediss://.");
  }

  if (env === "production") {
    if (!databaseUrl) {
      throw new WorkerConfigurationError(
        "Production requires WORKSPHERE_WORKER_DATABASE_URL for worksphere_worker outbox polling."
      );
    }
    if (!redisUrl) {
      throw new WorkerConfigurationError(
        "Production requires WORKSPHERE_WORKER_REDIS_URL for shared BullMQ/Redis durability."
      );
    }
  }

  return Object.freeze({
    env,
    databaseUrl,
    databaseCaCertPath,
    redisUrl,
    allowInMemory,
    pollIntervalMs: parseIntegerSetting(
      environ.WORKSPHERE_WORKER_POLL_INTERVAL_MS,
      1000,
      "WORKSPHERE_WORKER_POLL_INTERVAL_MS",
      50,
      60_000
    ),
    batchLimit: parseIntegerSetting(
      environ.WORKSPHERE_WORKER_BATCH_LIMIT,
      25,
      "WORKSPHERE_WORKER_BATCH_LIMIT",
      1,
      500
    ),
    leaseSeconds: parseIntegerSetting(
      environ.WORKSPHERE_WORKER_LEASE_SECONDS,
      60,
      "WORKSPHERE_WORKER_LEASE_SECONDS",
      5,
      3600
    )
  });
}

export async function buildBullMqQueueAdapter(
  redisUrl,
  { queueName = "worksphere-jobs", RedisClass, QueueClass } = {}
) {
  if (!redisUrl || !/^rediss?:\/\//i.test(redisUrl)) {
    throw new WorkerConfigurationError("WORKSPHERE_WORKER_REDIS_URL must use redis:// or rediss://.");
  }
  return BullMqQueueAdapter.fromRedisUrl(redisUrl, { queueName, RedisClass, QueueClass });
}

export async function buildPostgresOutboxStore(
  databaseUrl,
  { poolFactory = null, leaseSeconds = 60, caCertPath = null } = {}
) {
  if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
    throw new WorkerConfigurationError("WORKSPHERE_WORKER_DATABASE_URL must use postgresql:// or postgres://.");
  }
  const poolOptions = await createVerifiedPostgresPoolOptions(databaseUrl, caCertPath);
  let pool;
  if (poolFactory) {
    pool = await poolFactory(databaseUrl, poolOptions);
  } else {
    let pgModule;
    try {
      pgModule = await import("pg");
    } catch {
      throw new WorkerConfigurationError(
        "Production outbox polling requires the 'pg' package or an explicit PostgresOutboxStore."
      );
    }
    const Pool = pgModule.default?.Pool ?? pgModule.Pool;
    pool = new Pool({
      ...poolOptions,
      connectionTimeoutMillis: 5000,
      statement_timeout: 15_000
    });
  }
  pool.on?.("error", () => {});
  return new PostgresOutboxStore({ pool, leaseSeconds });
}

export async function buildPostgresMaintenanceStore(
  databaseUrl,
  {
    poolFactory = null,
    pool = null,
    attachmentCleanupLimit = 25,
    attachmentLeaseSeconds = 300,
    rateLimitPruneBatchSize = 250,
    caCertPath = null
  } = {}
) {
  let resolvedPool = pool;
  if (!resolvedPool) {
    if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
      throw new WorkerConfigurationError("WORKSPHERE_WORKER_DATABASE_URL must use postgresql:// or postgres://.");
    }
    if (poolFactory) {
      const poolOptions = await createVerifiedPostgresPoolOptions(databaseUrl, caCertPath);
      resolvedPool = await poolFactory(databaseUrl, poolOptions);
    } else {
      let pgModule;
      try {
        pgModule = await import("pg");
      } catch {
        throw new WorkerConfigurationError(
          "Production worker maintenance requires the 'pg' package or an explicit PostgresMaintenanceStore."
        );
      }
      const Pool = pgModule.default?.Pool ?? pgModule.Pool;
      const poolOptions = await createVerifiedPostgresPoolOptions(databaseUrl, caCertPath);
      resolvedPool = new Pool({
        ...poolOptions,
        connectionTimeoutMillis: 5000,
        statement_timeout: 15_000
      });
    }
  }
  resolvedPool.on?.("error", () => {});
  return new PostgresMaintenanceStore({
    pool: resolvedPool,
    attachmentCleanupLimit,
    attachmentLeaseSeconds,
    rateLimitPruneBatchSize
  });
}

export function createWorkerRuntime(
  config,
  {
    outboxStore = null,
    maintenanceStore = null,
    attachmentStorage = null,
    queueAdapter = null,
    bullmqWorker = null,
    handlers = null,
    logger = () => {}
  } = {}
) {
  let resolvedQueue = queueAdapter;
  if (!resolvedQueue && config.allowInMemory && config.env === "test") {
    resolvedQueue = new InMemoryQueueAdapter();
  }
  if (!resolvedQueue) {
    throw new WorkerConfigurationError(
      "A durable BullMQ/Redis QueueAdapter instance is required outside isolated test mode."
    );
  }

  let resolvedStore = outboxStore;
  if (!resolvedStore) {
    throw new WorkerConfigurationError(
      "A PostgresOutboxStore instance (backed by worksphere_worker) is required to poll notification_outbox."
    );
  }
  if (!(resolvedStore instanceof PostgresOutboxStore) && typeof resolvedStore.claimBatch !== "function") {
    throw new WorkerConfigurationError("outboxStore must implement claimBatch, markForwarded, and markFailed.");
  }

  const resolvedHandlers = handlers ?? createJobHandlers();
  const outboxBridge = new OutboxBridge({
    outboxStore: resolvedStore,
    queueAdapter: resolvedQueue
  });
  const workerRunner = new WorkerRunner({
    queueAdapter: resolvedQueue,
    handlers: resolvedHandlers,
    logger,
    pollIntervalMs: config.pollIntervalMs
  });

  return new OutboxWorkerService({
    outboxBridge,
    workerRunner,
    queueAdapter: resolvedQueue,
    bullmqWorker,
    maintenanceStore,
    attachmentStorage,
    batchLimit: config.batchLimit,
    pollIntervalMs: config.pollIntervalMs,
    leaseMs: config.leaseSeconds * 1000,
    logger,
    readiness: () => Object.freeze({
      env: config.env,
      databaseConfigured: Boolean(config.databaseUrl),
      redisConfigured: Boolean(config.redisUrl),
      outboxStoreConfigured: Boolean(resolvedStore),
      durableQueueConfigured: !(resolvedQueue instanceof InMemoryQueueAdapter),
      handlers: resolvedHandlers[HANDLER_READINESS_SYMBOL] ?? getHandlerReadiness()
    })
  });
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  try {
    const config = loadWorkerRuntimeConfig();
    const outboxStore = config.databaseUrl
      ? await buildPostgresOutboxStore(config.databaseUrl, {
          leaseSeconds: config.leaseSeconds,
          caCertPath: config.databaseCaCertPath
        })
      : null;
    const maintenanceStore = outboxStore?._pool
      ? await buildPostgresMaintenanceStore(config.databaseUrl, {
          pool: outboxStore._pool,
          caCertPath: config.databaseCaCertPath
        })
      : null;
    const queueAdapter = config.redisUrl
      ? await buildBullMqQueueAdapter(config.redisUrl)
      : null;
    const handlers = createJobHandlers();
    const bullmqWorker = config.redisUrl
      ? createBullMqWorker(config.redisUrl, {
          handlers,
          logger: (entry) => console.log(JSON.stringify(entry))
        })
      : null;
    const service = createWorkerRuntime(config, {
      outboxStore,
      maintenanceStore,
      queueAdapter,
      bullmqWorker,
      handlers,
      logger: (entry) => console.log(JSON.stringify(entry))
    });
    service.start();
    let shutdownPromise = null;
    const stop = () => {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        try {
          const result = await service.shutdown({ timeoutMs: 10_000 });
          process.exit(result?.drained === false ? 1 : 0);
        } catch (err) {
          console.error(sanitizeWorkerErrorText(err?.message ?? "Worker shutdown failed."));
          process.exit(1);
        }
      })();
      return shutdownPromise;
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  } catch (error) {
    console.error(sanitizeWorkerErrorText(error?.message ?? "Worker startup failed."));
    process.exit(1);
  }
}
