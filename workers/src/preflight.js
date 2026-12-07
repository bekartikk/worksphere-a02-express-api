import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHandlerReadiness } from "./handlers.js";
import { loadWorkerRuntimeConfig, sanitizeWorkerErrorText } from "./runtime.js";
import { createVerifiedPostgresPoolOptions } from "./postgres-tls.js";

const EXPECTED_WORKER_ROLE = "worksphere_worker";

const REQUIRED_OUTBOX_COLUMNS = Object.freeze([
  "id",
  "organization_id",
  "task_id",
  "project_id",
  "recipient_user_id",
  "created_by_user_id",
  "idempotency_key",
  "event_type",
  "task_version",
  "event_data",
  "created_at",
  "available_at",
  "attempt_count",
  "max_attempts",
  "claimed_until",
  "claim_token",
  "delivered_at",
  "dead_lettered_at",
  "forwarded_job_id",
  "last_error_code"
]);

const REQUIRED_OUTBOX_FUNCTIONS = Object.freeze([
  "public.claim_notification_outbox(integer,integer)",
  "public.mark_outbox_delivered(uuid,uuid,text)",
  "public.mark_outbox_retry(uuid,uuid,text,bigint)",
  "public.mark_outbox_dead_letter(uuid,uuid,text)",
  "public.mark_outbox_ack_error(uuid,uuid,text,text)"
]);

const REQUIRED_ATTACHMENT_FUNCTIONS_0015 = Object.freeze([
  "public.claim_attachment_cleanup(integer,integer)",
  "public.complete_attachment_cleanup(uuid,uuid)",
  "public.retry_attachment_cleanup(uuid,uuid,text)"
]);

const RATE_LIMIT_PRUNE_FUNCTION_0016 =
  "worksphere_rate_limit.prune_expired_rate_limits(integer)";

function isProviderRestrictionError(error) {
  const msg = String(error?.message ?? "").toLowerCase();
  return (
    msg.includes("noperm") ||
    msg.includes("unknown command") ||
    msg.includes("not allowed") ||
    msg.includes("unsupported") ||
    msg.includes("permission") ||
    msg.includes("disabled")
  );
}

async function inspectRedisVersion(redisClient) {
  if (typeof redisClient?.info !== "function") {
    return {
      status: "unsupported",
      state: "unknown/unverified",
      version: null,
      detail: "Redis client does not expose read-only INFO inspection."
    };
  }
  try {
    const infoServer = String(await redisClient.info("server"));
    const match = /^redis_version:(\d+)\.(\d+)(?:\.(\d+))?/m.exec(infoServer);
    if (!match) {
      return {
        status: "unsupported",
        state: "unknown/unverified",
        version: null,
        detail: "Provider omitted redis_version from INFO server."
      };
    }
    const major = Number(match[1]);
    const version = match[3] !== undefined ? `${match[1]}.${match[2]}.${match[3]}` : `${match[1]}.${match[2]}`;
    if (major >= 7) {
      return { status: "pass", state: "verified", version };
    }
    return {
      status: "fail",
      state: "below_minimum",
      version,
      detail: `Redis >= 7 is required; detected ${version}.`
    };
  } catch (error) {
    if (isProviderRestrictionError(error)) {
      return {
        status: "unsupported",
        state: "unknown/unverified",
        version: null,
        detail: "Provider denied read-only INFO server metadata."
      };
    }
    return {
      status: "unsupported",
      state: "unknown/unverified",
      version: null,
      detail: sanitizeWorkerErrorText(error?.message ?? "INFO server failed.")
    };
  }
}

async function inspectRedisAof(redisClient) {
  if (typeof redisClient?.info === "function") {
    try {
      const infoPersistence = String(await redisClient.info("persistence"));
      const match = /^aof_enabled:([01])\s*$/m.exec(infoPersistence);
      if (match) {
        const enabled = match[1] === "1";
        return enabled
          ? { status: "pass", state: "enabled", aofEnabled: true }
          : {
              status: "fail",
              state: "disabled",
              aofEnabled: false,
              detail: "INFO persistence reports aof_enabled=0; AOF persistence is required."
            };
      }
    } catch (error) {
      if (!isProviderRestrictionError(error)) {
        return {
          status: "unsupported",
          state: "unknown/unverified",
          aofEnabled: null,
          detail: sanitizeWorkerErrorText(error?.message ?? "INFO persistence failed.")
        };
      }
    }
  }

  if (typeof redisClient?.config === "function") {
    try {
      const configRes = await redisClient.config("GET", "appendonly");
      let rawVal = null;
      if (Array.isArray(configRes) && configRes.length >= 2) {
        rawVal = String(configRes[1]).trim().toLowerCase();
      } else if (configRes && typeof configRes === "object" && "appendonly" in configRes) {
        rawVal = String(configRes.appendonly).trim().toLowerCase();
      }
      if (rawVal === "yes") {
        return { status: "pass", state: "enabled", aofEnabled: true };
      }
      if (rawVal === "no") {
        return {
          status: "fail",
          state: "disabled",
          aofEnabled: false,
          detail: "CONFIG GET appendonly reports 'no'; AOF persistence is required."
        };
      }
    } catch (error) {
      if (isProviderRestrictionError(error)) {
        return {
          status: "unsupported",
          state: "unknown/unverified",
          aofEnabled: null,
          detail: "Provider denied persistence metadata (INFO persistence / CONFIG GET appendonly)."
        };
      }
      return {
        status: "unsupported",
        state: "unknown/unverified",
        aofEnabled: null,
        detail: sanitizeWorkerErrorText(error?.message ?? "CONFIG GET appendonly failed.")
      };
    }
  }

  return {
    status: "unsupported",
    state: "unknown/unverified",
    aofEnabled: null,
    detail: "Provider denied or omitted persistence metadata."
  };
}

export async function runWorkerPreflight({
  environ = process.env,
  pgPoolFactory = null,
  redisFactory = null
} = {}) {
  const envReport = {
    WORKSPHERE_WORKER_ENV: String(environ.WORKSPHERE_WORKER_ENV ?? "").trim() || null,
    WORKSPHERE_WORKER_DATABASE_URL_SET: Boolean(String(environ.WORKSPHERE_WORKER_DATABASE_URL ?? "").trim()),
    WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH_SET: Boolean(String(environ.WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH ?? "").trim()),
    WORKSPHERE_WORKER_REDIS_URL_SET: Boolean(String(environ.WORKSPHERE_WORKER_REDIS_URL ?? "").trim())
  };

  let config;
  try {
    config = loadWorkerRuntimeConfig(environ);
  } catch (error) {
    return {
      ok: false,
      report: {
        service: "worksphere-workers",
        ok: false,
        status: "not_configured",
        stage: "config",
        env: envReport,
        error: sanitizeWorkerErrorText(error?.message),
        dependencyReachabilityOnly: true,
        queueProcessingVerified: false,
        endToEndDeliveryVerified: false,
        handlersConfigured: getHandlerReadiness()
      }
    };
  }

  if (!config.databaseUrl || !config.redisUrl) {
    const missing = [
      !config.databaseUrl ? "WORKSPHERE_WORKER_DATABASE_URL" : null,
      !config.redisUrl ? "WORKSPHERE_WORKER_REDIS_URL" : null
    ].filter(Boolean);
    return {
      ok: false,
      report: {
        service: "worksphere-workers",
        ok: false,
        status: "not_configured",
        stage: "config",
        env: envReport,
        error: `Missing required live preflight variables: ${missing.join(", ")}.`,
        dependencyReachabilityOnly: true,
        queueProcessingVerified: false,
        endToEndDeliveryVerified: false,
        handlersConfigured: getHandlerReadiness()
      }
    };
  }

  let postgres = { ok: false, status: "fail" };
  let pool = null;
  let client = null;
  let txStarted = false;
  try {
    if (pgPoolFactory) {
      const poolOptions = await createVerifiedPostgresPoolOptions(
        config.databaseUrl,
        config.databaseCaCertPath
      );
      pool = await pgPoolFactory(config.databaseUrl, poolOptions);
    } else {
      const pgModule = await import("pg");
      const Pool = pgModule.default?.Pool ?? pgModule.Pool;
      const poolOptions = await createVerifiedPostgresPoolOptions(
        config.databaseUrl,
        config.databaseCaCertPath
      );
      pool = new Pool({
        ...poolOptions,
        connectionTimeoutMillis: 5000,
        statement_timeout: 5000
      });
    }
    pool.on?.("error", () => {});
    client = typeof pool.connect === "function" ? await pool.connect() : pool;
    await client.query("BEGIN READ ONLY");
    txStarted = true;
    await client.query("SET LOCAL statement_timeout = '5000ms'");

    const identityResult = await client.query(
      "SELECT current_database() AS database_name, session_user AS connected_role, version() AS server_version"
    );
    const identityRow = identityResult.rows?.[0] ?? {};
    const connectedRole = String(identityRow.connected_role ?? "");
    const roleMatches = connectedRole === EXPECTED_WORKER_ROLE;

    const tableResult = await client.query(
      `SELECT
         to_regclass('public.notification_outbox') IS NOT NULL AS present,
         CASE
           WHEN to_regclass('public.notification_outbox') IS NULL THEN false
           ELSE NOT pg_catalog.has_table_privilege(
             session_user,
             to_regclass('public.notification_outbox'),
             'SELECT,INSERT,UPDATE,DELETE'
           )
         END AS direct_table_access_revoked`
    );
    const outboxTablePresent = Boolean(tableResult.rows?.[0]?.present);
    const directTableAccessRevoked = Boolean(tableResult.rows?.[0]?.direct_table_access_revoked);

    let missingColumns = [...REQUIRED_OUTBOX_COLUMNS];
    if (outboxTablePresent) {
      const colResult = await client.query(
        `SELECT attname
         FROM pg_catalog.pg_attribute
         WHERE attrelid = to_regclass('public.notification_outbox')
           AND attnum > 0
           AND NOT attisdropped`
      );
      const presentCols = new Set((colResult.rows ?? []).map((row) => row.attname));
      missingColumns = REQUIRED_OUTBOX_COLUMNS.filter((col) => !presentCols.has(col));
    }

    const fnResult = await client.query(
      `SELECT fn_sig,
              to_regprocedure(fn_sig) IS NOT NULL AS exists,
              CASE
                WHEN to_regprocedure(fn_sig) IS NULL THEN false
                ELSE pg_catalog.has_function_privilege(session_user, to_regprocedure(fn_sig), 'EXECUTE')
              END AS can_execute
       FROM unnest($1::text[]) AS fn_sig`,
      [REQUIRED_OUTBOX_FUNCTIONS]
    );
    const fnRows = fnResult.rows ?? [];
    const missingFunctions = fnRows
      .filter((row) => !row.exists)
      .map((row) => row.fn_sig);
    const unprivilegedFunctions = fnRows
      .filter((row) => row.exists && !row.can_execute)
      .map((row) => row.fn_sig);

    // 0015 attachment cleanup worker contracts (read-only pg_catalog checks)
    const attachFnResult = await client.query(
      `SELECT fn_sig,
              to_regprocedure(fn_sig) IS NOT NULL AS exists,
              CASE
                WHEN to_regprocedure(fn_sig) IS NULL THEN false
                ELSE pg_catalog.has_function_privilege(session_user, to_regprocedure(fn_sig), 'EXECUTE')
              END AS can_execute
       FROM unnest($1::text[]) AS fn_sig`,
      [REQUIRED_ATTACHMENT_FUNCTIONS_0015]
    );
    const attachFnRows = attachFnResult.rows ?? [];
    const missingAttachmentFunctions = attachFnRows.filter((row) => !row.exists).map((row) => row.fn_sig);
    const unprivilegedAttachmentFunctions = attachFnRows
      .filter((row) => row.exists && !row.can_execute)
      .map((row) => row.fn_sig);
    const attachTableResult = await client.query(
      `SELECT
         CASE
           WHEN to_regclass('public.attachments') IS NULL THEN false
           ELSE NOT pg_catalog.has_table_privilege(
             session_user,
             to_regclass('public.attachments'),
             'SELECT,INSERT,UPDATE,DELETE'
           )
         END AS attachments_revoked,
         CASE
           WHEN to_regclass('public.attachment_events') IS NULL THEN false
           ELSE NOT pg_catalog.has_table_privilege(
             session_user,
             to_regclass('public.attachment_events'),
             'SELECT,INSERT,UPDATE,DELETE'
           )
         END AS attachment_events_revoked`
    );
    const attachDirectRevoked =
      Boolean(attachTableResult.rows?.[0]?.attachments_revoked) &&
      Boolean(attachTableResult.rows?.[0]?.attachment_events_revoked);
    const attachments0015Ok =
      missingAttachmentFunctions.length === 0 &&
      unprivilegedAttachmentFunctions.length === 0 &&
      attachDirectRevoked;

    // 0016 rate-limit prune worker contract (read-only pg_catalog checks)
    const rateLimitResult = await client.query(
      `SELECT
         CASE
           WHEN pg_catalog.to_regnamespace('worksphere_rate_limit') IS NULL THEN false
           ELSE pg_catalog.has_schema_privilege(
             session_user,
             pg_catalog.to_regnamespace('worksphere_rate_limit'),
             'USAGE'
           )
         END AS schema_usage,
         to_regprocedure($1) IS NOT NULL AS fn_exists,
         CASE
           WHEN to_regprocedure($1) IS NULL THEN false
           ELSE pg_catalog.has_function_privilege(session_user, to_regprocedure($1), 'EXECUTE')
         END AS can_execute,
         CASE
           WHEN to_regclass('worksphere_rate_limit.rate_limit_buckets') IS NULL THEN false
           ELSE NOT pg_catalog.has_table_privilege(
             session_user,
             to_regclass('worksphere_rate_limit.rate_limit_buckets'),
             'SELECT,INSERT,UPDATE,DELETE'
           )
         END AS buckets_revoked`,
      [RATE_LIMIT_PRUNE_FUNCTION_0016]
    );
    const rlRow = rateLimitResult.rows?.[0] ?? {};
    const rateLimit0016Ok =
      Boolean(rlRow.schema_usage) &&
      Boolean(rlRow.fn_exists) &&
      Boolean(rlRow.can_execute) &&
      Boolean(rlRow.buckets_revoked);

    await client.query("ROLLBACK");
    txStarted = false;

    const schemaOk =
      roleMatches &&
      outboxTablePresent &&
      directTableAccessRevoked &&
      missingColumns.length === 0 &&
      missingFunctions.length === 0 &&
      unprivilegedFunctions.length === 0 &&
      attachments0015Ok &&
      rateLimit0016Ok;

    postgres = {
      ok: schemaOk,
      status: schemaOk ? "pass" : "fail",
      database: String(identityRow.database_name ?? ""),
      role: connectedRole,
      expectedRole: EXPECTED_WORKER_ROLE,
      roleMatches,
      serverVersion: String(identityRow.server_version ?? ""),
      outboxTablePresent,
      directTableAccessRevoked,
      missingColumns,
      missingFunctions,
      unprivilegedFunctions,
      maintenanceContracts: {
        attachments0015: {
          ok: attachments0015Ok,
          status: attachments0015Ok ? "pass" : "fail",
          missingFunctions: missingAttachmentFunctions,
          unprivilegedFunctions: unprivilegedAttachmentFunctions,
          directTableAccessRevoked: attachDirectRevoked
        },
        rateLimit0016: {
          ok: rateLimit0016Ok,
          status: rateLimit0016Ok ? "pass" : "fail",
          schemaUsage: Boolean(rlRow.schema_usage),
          functionExists: Boolean(rlRow.fn_exists),
          canExecute: Boolean(rlRow.can_execute),
          directTableAccessRevoked: Boolean(rlRow.buckets_revoked)
        }
      }
    };
  } catch (error) {
    if (txStarted && client) {
      await client.query("ROLLBACK").catch(() => {});
    }
    postgres = {
      ok: false,
      status: "fail",
      error: `${error?.name ?? "Error"}: ${sanitizeWorkerErrorText(error?.message ?? "PostgreSQL preflight failed.")}`
    };
  } finally {
    if (client && typeof client.release === "function") {
      try {
        client.release();
      } catch {
        // Ignore release errors during cleanup.
      }
    }
    if (pool && typeof pool.end === "function") {
      await pool.end().catch(() => {});
    }
  }

  let redis = { ok: false, status: "fail" };
  let redisClient = null;
  try {
    if (redisFactory) {
      redisClient = await redisFactory(config.redisUrl);
    } else {
      const ioredisModule = await import("ioredis");
      const Redis = ioredisModule.default ?? ioredisModule.Redis ?? ioredisModule;
      redisClient = new Redis(config.redisUrl, {
        connectTimeout: 3000,
        maxRetriesPerRequest: 1,
        lazyConnect: true
      });
    }
    redisClient.on?.("error", () => {});
    const pong = await redisClient.ping();
    const pingOk = pong === "PONG" || pong === true;
    const versionCheck = pingOk
      ? await inspectRedisVersion(redisClient)
      : { status: "fail", state: "unreachable", version: null };
    const aofCheck = pingOk
      ? await inspectRedisAof(redisClient)
      : { status: "fail", state: "unreachable", aofEnabled: null };

    const redisOk = pingOk && versionCheck.status !== "fail" && aofCheck.status !== "fail";
    const durabilityVerified = versionCheck.status === "pass" && aofCheck.status === "pass";

    redis = {
      ok: redisOk,
      status: redisOk ? "pass" : "fail",
      ping: String(pong),
      versionCheck,
      aofCheck,
      durabilityVerified
    };
  } catch (error) {
    redis = {
      ok: false,
      status: "fail",
      error: `${error?.name ?? "Error"}: ${sanitizeWorkerErrorText(error?.message ?? "Redis preflight failed.")}`
    };
  } finally {
    if (redisClient) {
      if (typeof redisClient.quit === "function") {
        await redisClient.quit().catch(() => {
          redisClient.disconnect?.();
        });
      } else if (typeof redisClient.disconnect === "function") {
        redisClient.disconnect();
      }
    }
  }

  const ok = Boolean(postgres.ok) && Boolean(redis.ok);
  return {
    ok,
    report: {
      service: "worksphere-workers",
      ok,
      status: ok ? "pass" : "fail",
      env: envReport,
      postgres,
      redis,
      dependencyReachabilityOnly: true,
      queueProcessingVerified: false,
      endToEndDeliveryVerified: false,
      handlersConfigured: getHandlerReadiness(),
      note:
        "Preflight checks dependency reachability, worksphere_worker role identity, read-only 0006/0010 outbox contracts, and read-only Redis version/AOF metadata (reported as unknown/unverified when restricted by the provider). It never claims outbox rows, enqueues jobs, or verifies end-to-end delivery."
    }
  };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const { ok, report } = await runWorkerPreflight();
  console.log(JSON.stringify(report, null, 2));
  process.exit(ok ? 0 : 1);
}
