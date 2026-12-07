import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  BullMqQueueAdapter,
  InMemoryNotificationSink,
  InMemoryQueueAdapter,
  JobValidationError,
  OutboxBridge,
  OutboxWorkerService,
  PermanentJobError,
  WorkerConfigurationError,
  WorkerRunner,
  buildBullMqQueueAdapter,
  buildPostgresOutboxStore,
  computeBackoffDelayMs,
  createBullMqJobId,
  createBullMqWorker,
  createJobHandlers,
  createWorkerRuntime,
  dispatchValidatedJob,
  getHandlerReadiness,
  validateInvitationDeliveryReceipt,
  loadWorkerRuntimeConfig,
  outboxRowToJobDefinition,
  PostgresOutboxStore,
  sanitizeLogRecord,
  validateJobDefinition
} from "../src/index.js";

const orgA = "11111111-1111-4111-8111-111111111111";
const orgB = "22222222-2222-4222-8222-222222222222";
const projA = "33333333-3333-4333-8333-333333333331";
const taskA = "55555555-5555-4555-8555-000000000001";
const userA = "44444444-4444-4444-8444-444444444441";
const actorA = "44444444-4444-4444-8444-444444444442";
const inviteId = "66666666-6666-4666-8666-000000000001";
const webhookId = "77777777-7777-4777-8777-000000000001";
const deliveryId = "88888888-8888-4888-8888-000000000001";

function baseTaskJob(overrides = {}) {
  return {
    jobType: "task.notification",
    organizationId: orgA,
    idempotencyKey: `task:${taskA}:v2:task.assigned:${userA}`,
    payload: {
      taskId: taskA,
      projectId: projA,
      recipientUserId: userA,
      actorUserId: actorA,
      eventType: "task.assigned",
      taskVersion: 2,
      summary: { changedFields: ["assigneeUserId"] }
    },
    ...overrides
  };
}

function assertFailClosedWorkerPrivilegePreflight(source) {
  const preflight = source.match(/DO \$preflight\$([\s\S]*?)\$preflight\$;/i)?.[1];
  assert.ok(preflight, "migration must contain a bounded worker privilege preflight");

  const privilegeCheck = preflight.match(
    /IF NOT pg_catalog\.has_database_privilege[\s\S]*?THEN\s+RAISE EXCEPTION 'worker requires database CONNECT[\s\S]*?END IF;/i
  )?.[0];
  assert.ok(privilegeCheck, "database and schema privilege checks must fail through one preflight condition");
  assert.match(
    privilegeCheck,
    /NOT pg_catalog\.has_database_privilege\(worker_role\.oid,\s*pg_catalog\.current_database\(\),\s*'CONNECT'\)\s+OR\s+pg_catalog\.has_database_privilege\(worker_role\.oid,\s*pg_catalog\.current_database\(\),\s*'CREATE'\)\s+OR\s+pg_catalog\.has_database_privilege\(worker_role\.oid,\s*pg_catalog\.current_database\(\),\s*'TEMPORARY'/i
  );
  assert.match(
    privilegeCheck,
    /NOT pg_catalog\.has_schema_privilege\(worker_role\.oid,\s*'public',\s*'USAGE'\)\s+OR\s+pg_catalog\.has_schema_privilege\(worker_role\.oid,\s*'public',\s*'CREATE'\)/i
  );
  assert.match(
    privilegeCheck,
    /OR\s+EXISTS\s*\([\s\S]*?namespace\.nspname <> 'public'[\s\S]*?pg_catalog\.has_schema_privilege\(worker_role\.oid,\s*namespace\.oid,\s*'USAGE'\)\s+OR\s+pg_catalog\.has_schema_privilege\(worker_role\.oid,\s*namespace\.oid,\s*'CREATE'\)[\s\S]*?\)\s+OR\s+NOT pg_catalog\.has_schema_privilege\(migrator_role\.oid,\s*'public',\s*'CREATE'\)/i
  );

  const objectGuardStart = preflight.indexOf("-- The worker role is provisioned out of band.");
  const objectGuardEnd = preflight.indexOf("-- PUBLIC has no table or sequence privileges", objectGuardStart);
  const objectGuard = objectGuardStart >= 0 && objectGuardEnd > objectGuardStart
    ? preflight.slice(objectGuardStart, objectGuardEnd)
    : "";
  assert.match(
    objectGuard,
    /IF EXISTS\s*\([\s\S]*?pg_catalog\.pg_class[\s\S]*?pg_catalog\.aclexplode\(relation\.relacl\)[\s\S]*?relation\.relkind IN \('r', 'p', 'v', 'm', 'f', 'S'\)[\s\S]*?relation\.relowner = worker_role\.oid[\s\S]*?acl\.grantee = worker_role\.oid[\s\S]*?\)\s+OR EXISTS\s*\([\s\S]*?pg_catalog\.pg_proc[\s\S]*?pg_catalog\.aclexplode\(routine\.proacl\)[\s\S]*?routine\.proowner = worker_role\.oid[\s\S]*?acl\.grantee = worker_role\.oid[\s\S]*?\)\s+THEN\s+RAISE EXCEPTION 'worksphere_worker must not own or have direct privileges/i
  );

  const publicGuardStart = preflight.indexOf("-- PUBLIC has no table or sequence privileges");
  const publicGuardEnd = preflight.indexOf("-- Column ACLs are separate", publicGuardStart);
  const publicGuard = publicGuardStart >= 0 && publicGuardEnd > publicGuardStart
    ? preflight.slice(publicGuardStart, publicGuardEnd)
    : "";
  assert.match(
    publicGuard,
    /IF EXISTS\s*\([\s\S]*?pg_catalog\.pg_class[\s\S]*?pg_catalog\.aclexplode\([\s\S]*?COALESCE\([\s\S]*?relation\.relacl[\s\S]*?pg_catalog\.acldefault\([\s\S]*?relation\.relkind = 'S'[\s\S]*?acl\.grantee = 0[\s\S]*?\)\s+OR EXISTS\s*\([\s\S]*?pg_catalog\.pg_proc[\s\S]*?pg_catalog\.aclexplode\([\s\S]*?COALESCE\(routine\.proacl,\s*pg_catalog\.acldefault\('f',\s*routine\.proowner\)\)[\s\S]*?pg_catalog\.has_schema_privilege\(worker_role\.oid,\s*namespace\.oid,\s*'USAGE'\)[\s\S]*?routine\.prosecdef\s+AND acl\.grantee = 0\s+AND acl\.privilege_type = 'EXECUTE'[\s\S]*?\)\s+THEN\s+RAISE EXCEPTION 'PUBLIC must not grant table or sequence access/i
  );

  const columnGuardStart = preflight.indexOf("-- Column ACLs are separate");
  const columnGuardEnd = preflight.indexOf("IF NOT EXISTS (", columnGuardStart);
  const columnGuard = columnGuardStart >= 0 && columnGuardEnd > columnGuardStart
    ? preflight.slice(columnGuardStart, columnGuardEnd)
    : "";
  assert.match(
    columnGuard,
    /IF EXISTS\s*\([\s\S]*?pg_catalog\.pg_attribute AS column_acl[\s\S]*?pg_catalog\.aclexplode\(column_acl\.attacl\)[\s\S]*?pg_catalog\.has_schema_privilege\(worker_role\.oid,\s*namespace\.oid,\s*'USAGE'\)[\s\S]*?relation\.relkind IN \('r', 'p', 'v', 'm', 'f'\)[\s\S]*?column_acl\.attnum > 0[\s\S]*?NOT column_acl\.attisdropped[\s\S]*?acl\.privilege_type IN \('SELECT',\s*'INSERT',\s*'UPDATE',\s*'REFERENCES'\)[\s\S]*?\(\s*acl\.grantee = worker_role\.oid OR acl\.grantee = 0\s*\)[\s\S]*?\)\s+THEN\s+RAISE EXCEPTION 'worksphere_worker must not receive direct or PUBLIC column privileges/i
  );
}

test("validates all 4 job types and rejects malformed, cross-tenant, and sensitive payloads", () => {
  const validTask = validateJobDefinition(baseTaskJob());
  assert.equal(validTask.organizationId, orgA);
  assert.equal(validTask.jobType, "task.notification");

  const validWorkflow = validateJobDefinition({
    jobType: "workflow.action",
    organizationId: orgA,
    idempotencyKey: "wf:1",
    payload: { action: "escalate_overdue", resourceType: "task", resourceId: taskA, triggeredByUserId: actorA }
  });
  assert.equal(validWorkflow.payload.action, "escalate_overdue");

  const validInvite = validateJobDefinition({
    jobType: "invitation.notification",
    organizationId: orgA,
    idempotencyKey: `invite:${inviteId}`,
    payload: { invitationId: inviteId, recipientEmail: "User@Example.Test", invitedRole: "manager", invitedByUserId: actorA }
  });
  assert.equal(validInvite.payload.recipientEmail, "user@example.test");

  const validWebhook = validateJobDefinition({
    jobType: "webhook.delivery",
    organizationId: orgA,
    idempotencyKey: `wh:${deliveryId}`,
    payload: { webhookId, deliveryId, targetOrigin: "https://hooks.example.test", eventType: "task.status_changed", body: { status: "done" } }
  });
  assert.equal(validWebhook.payload.targetOrigin, "https://hooks.example.test");

  // Missing/invalid orgId, mismatched payload organizationId, HTTP webhook, sensitive keys
  assert.throws(() => validateJobDefinition(baseTaskJob({ organizationId: "not-uuid" })), JobValidationError);
  assert.throws(() => validateJobDefinition(baseTaskJob({ payload: { ...baseTaskJob().payload, organizationId: orgB } })), JobValidationError);
  assert.throws(() => validateJobDefinition({
    jobType: "webhook.delivery",
    organizationId: orgA,
    idempotencyKey: "wh:bad",
    payload: { webhookId, deliveryId, targetOrigin: "http://insecure.example.test", eventType: "x" }
  }), JobValidationError);
  assert.throws(() => validateJobDefinition(baseTaskJob({
    payload: { ...baseTaskJob().payload, summary: { sessionTokenHash: "secret-should-reject" } }
  })), JobValidationError);
});

test("enforces idempotency, retry backoff, dead-letter retention, and duplicate notification suppression", async () => {
  let clock = 1_764_800_000_000;
  const queue = new InMemoryQueueAdapter({ nowFn: () => clock });
  const sink = new InMemoryNotificationSink();
  const logs = [];

  // Duplicate idempotencyKey within same org is deduplicated; different org is distinct
  const first = queue.enqueue(baseTaskJob());
  const dup = queue.enqueue(baseTaskJob());
  const otherOrg = queue.enqueue(baseTaskJob({ organizationId: orgB }));
  assert.equal(first.deduplicated, false);
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.job.id, first.job.id);
  assert.equal(otherOrg.deduplicated, false);

  // Exponential backoff calculation bounds
  assert.equal(computeBackoffDelayMs(1, { baseDelayMs: 1000, maxDelayMs: 5000 }), 1000);
  assert.equal(computeBackoffDelayMs(2, { baseDelayMs: 1000, maxDelayMs: 5000 }), 2000);
  assert.equal(computeBackoffDelayMs(4, { baseDelayMs: 1000, maxDelayMs: 5000 }), 5000);

  let webhookAttempts = 0;
  const handlers = createJobHandlers({
    notificationSink: sink,
    webhookSender: async () => {
      webhookAttempts += 1;
      const err = new Error("upstream 503");
      err.code = "UPSTREAM_503";
      err.retryable = true;
      throw err;
    }
  });

  const runner = new WorkerRunner({
    queueAdapter: queue,
    handlers,
    nowFn: () => clock,
    logger: (rec) => logs.push(rec)
  });

  // Enqueue failing webhook job with maxAttempts=3
  const failing = queue.enqueue({
    jobType: "webhook.delivery",
    organizationId: orgA,
    idempotencyKey: `wh:${deliveryId}`,
    maxAttempts: 3,
    backoffBaseMs: 1000,
    backoffMaxMs: 4000,
    availableAtMs: clock,
    payload: { webhookId, deliveryId, targetOrigin: "https://hooks.example.test", eventType: "task.updated" }
  });

  // Drain task jobs + first webhook attempt
  await runner.drain();
  assert.equal(sink.listByOrganization(orgA).length, 1);
  assert.equal(sink.listByOrganization(orgB).length, 1);
  assert.equal(webhookAttempts, 1);
  assert.equal(queue.getJob(failing.job.id).state, "queued");
  assert.equal(queue.getJob(failing.job.id).availableAtMs, clock + 1000);

  // Attempt 2 at clock + 1000 -> backoff 2000ms
  clock += 1000;
  await runner.processOne();
  assert.equal(webhookAttempts, 2);
  assert.equal(queue.getJob(failing.job.id).state, "queued");
  assert.equal(queue.getJob(failing.job.id).availableAtMs, clock + 2000);

  // Attempt 3 at clock + 2000 -> moves to dead_lettered cleanly
  clock += 2000;
  await runner.processOne();
  assert.equal(webhookAttempts, 3);
  assert.equal(queue.getJob(failing.job.id).state, "dead_lettered");
  assert.equal(queue.listDeadLetters(orgA).length, 1);
  assert.equal(queue.listDeadLetters(orgB).length, 0);

  // Re-delivering same notification idempotency key to sink suppresses duplicate notification
  const dupDelivery = await sink.deliver({
    organizationId: orgA,
    idempotencyKey: `task:${taskA}:v2:task.assigned:${userA}`,
    taskId: taskA,
    eventType: "task.assigned"
  });
  assert.equal(dupDelivery.duplicate, true);
  assert.equal(sink.listByOrganization(orgA).length, 1);

  // Permanent validation errors fail straight to DLQ on first attempt without retry
  const permHandlers = createJobHandlers({
    notificationSink: {
      async deliver() {
        throw new PermanentJobError("Rejected permanently", "BAD_TARGET");
      }
    }
  });
  const permRunner = new WorkerRunner({ queueAdapter: queue, handlers: permHandlers, nowFn: () => clock });
  const permJob = queue.enqueue(baseTaskJob({ idempotencyKey: "perm-1", availableAtMs: clock }));
  await permRunner.processOne();
  assert.equal(queue.getJob(permJob.job.id).state, "dead_lettered");

  // Logs never contain email/credentials
  const serializedLogs = JSON.stringify(logs);
  assert.ok(!serializedLogs.includes("secret"));
  const safeLog = sanitizeLogRecord({ level: "info", event: "test", organizationId: orgA, token: "leak", password: "123" });
  assert.equal(safeLog.token, undefined);
  assert.equal(safeLog.password, undefined);
});

test("graceful shutdown awaits in-flight job completion without accepting new claims", async () => {
  const queue = new InMemoryQueueAdapter();
  let releaseHandler;
  const gate = new Promise((resolve) => {
    releaseHandler = resolve;
  });
  const runner = new WorkerRunner({
    queueAdapter: queue,
    handlers: createJobHandlers({
      notificationSink: {
        async deliver(event) {
          await gate;
          return { delivered: true, key: event.idempotencyKey };
        }
      }
    })
  });

  const jobA = queue.enqueue(baseTaskJob({ idempotencyKey: "inflight-1" }));
  const jobB = queue.enqueue(baseTaskJob({ idempotencyKey: "queued-after-shutdown" }));

  const inFlightPromise = runner.processOne();
  const shutdownPromise = runner.shutdown({ timeoutMs: 2000 });
  assert.equal(await runner.processOne(), null);

  releaseHandler();
  await Promise.all([inFlightPromise, shutdownPromise]);
  assert.equal(queue.getJob(jobA.job.id).state, "completed");
  assert.equal(queue.getJob(jobB.job.id).state, "queued");
});

test("outbox bridge maps 0006 outbox rows deterministically and preserves idempotency", async () => {
  const row = {
    id: "99999999-9999-4999-8999-000000000001",
    organization_id: orgA,
    task_id: taskA,
    project_id: projA,
    recipient_user_id: userA,
    created_by_user_id: actorA,
    idempotency_key: `task:${taskA}:v4:task.status_changed:${userA}`,
    event_type: "task.status_changed",
    task_version: 4,
    event_data: { taskId: taskA, taskVersion: 4, eventType: "task.status_changed" }
  };
  const jobDef = outboxRowToJobDefinition(row);
  assert.equal(jobDef.organizationId, orgA);
  assert.equal(jobDef.idempotencyKey, row.idempotency_key);

  const queue = new InMemoryQueueAdapter();
  const forwardedIds = [];
  const failedCalls = [];
  const bridge = new OutboxBridge({
    queueAdapter: queue,
    outboxStore: {
      async claimBatch() { return [row, { ...row, id: "99999999-9999-4999-8999-000000000002" }]; },
      async markForwarded(id) { forwardedIds.push(id); },
      async markFailed(id, code) { failedCalls.push({ id, code }); }
    }
  });

  const out = await bridge.forwardBatch();
  assert.equal(out.length, 2);
  assert.equal(out[0].deduplicated, false);
  assert.equal(out[1].deduplicated, true);
  assert.equal(forwardedIds.length, 2);
  assert.equal(failedCalls.length, 0);
});

test("outbox bridge passes the claim token to persistent-store state transitions", async () => {
  const claimToken = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const row = {
    id: "99999999-9999-4999-8999-000000000020",
    organization_id: orgA,
    task_id: taskA,
    project_id: projA,
    recipient_user_id: userA,
    created_by_user_id: actorA,
    idempotency_key: `task:${taskA}:v7:task.assigned:${userA}`,
    event_type: "task.assigned",
    task_version: 7,
    event_data: {},
    claim_token: claimToken,
    attempt_count: 1
  };
  let forwarded;
  const bridge = new OutboxBridge({
    queueAdapter: new InMemoryQueueAdapter(),
    outboxStore: {
      async claimBatch() { return [row]; },
      async markForwarded(id, jobId, options) { forwarded = { id, jobId, options }; },
      async markFailed() {}
    }
  });

  await bridge.forwardBatch();
  assert.equal(forwarded.id, row.id);
  assert.equal(forwarded.options.claimToken, claimToken);
});

test("PostgresOutboxStore calls only the scoped outbox functions with bounded retry state", async () => {
  const claimToken = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const row = {
    id: "99999999-9999-4999-8999-000000000030",
    organization_id: orgA,
    task_id: taskA,
    project_id: projA,
    recipient_user_id: userA,
    created_by_user_id: actorA,
    idempotency_key: `task:${taskA}:v8:task.assigned:${userA}`,
    event_type: "task.assigned",
    task_version: 8,
    event_data: {},
    claim_token: claimToken,
    attempt_count: 3
  };
  const calls = [];
  const store = new PostgresOutboxStore({
    pool: {
      async query(sql, params) {
        calls.push({ sql, params });
        if (sql.includes("claim_notification_outbox")) return { rows: [row] };
        if (sql.includes("mark_outbox_retry")) return { rows: [{ result: "retry_scheduled" }] };
        return { rows: [{ updated: true }] };
      }
    },
    leaseSeconds: 45,
    retryBaseMs: 1000,
    retryMaxMs: 10_000
  });

  assert.deepEqual(await store.claimBatch({ limit: 2 }), [row]);
  await store.markFailed(row.id, "UPSTREAM_503", {
    retryable: true,
    claimToken,
    attemptCount: row.attempt_count
  });
  await store.markForwarded(row.id, "queue-job-1", { claimToken });
  await store.markAckError(row.id, "ACK_TIMEOUT", "queue-job-1", { claimToken });
  await store.markPermanentFailure(row.id, "INVALID_JOB_PAYLOAD", { claimToken });

  assert.deepEqual(calls.map(({ sql }) => sql.match(/(?:claim_notification_outbox|mark_outbox_[a-z_]+)/)?.[0]), [
    "claim_notification_outbox",
    "mark_outbox_retry",
    "mark_outbox_delivered",
    "mark_outbox_ack_error",
    "mark_outbox_dead_letter"
  ]);
  assert.deepEqual(calls[0].params, [2, 45]);
  assert.equal(calls[1].params[3], 4000);
});

test("migration 0010 requires a pre-provisioned least-privilege worker and function-only outbox access", async () => {
  const sql = await readFile(new URL("../../database/migrations/0010_worker_outbox_access.sql", import.meta.url), "utf8");
  assertFailClosedWorkerPrivilegePreflight(sql);
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(/'CONNECT'\)\s+OR\s+pg_catalog\.has_database_privilege/, "'CONNECT') AND pg_catalog.has_database_privilege")
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        /'USAGE'\)\s+OR\s+pg_catalog\.has_schema_privilege\(worker_role\.oid,\s*'public',\s*'CREATE'\)/,
        "'USAGE') AND pg_catalog.has_schema_privilege(worker_role.oid, 'public', 'CREATE')"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        /(-- PUBLIC has no table or sequence privileges[\s\S]*?)\s\) OR EXISTS/,
        "$1) AND EXISTS"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        /(-- PUBLIC has no table or sequence privileges[\s\S]*?acl\.grantee = )0/,
        "$1worker_role.oid"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        /has_schema_privilege\(worker_role\.oid,\s*namespace\.oid,\s*'USAGE'\)\s+OR\s+pg_catalog\.has_schema_privilege/,
        "has_schema_privilege(worker_role.oid, namespace.oid, 'USAGE') AND pg_catalog.has_schema_privilege"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(/  -- PUBLIC has no table or sequence privileges[\s\S]*?  END IF;\r?\n(?=  -- Column ACLs are separate)/, "")
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        "NOT pg_catalog.has_schema_privilege(worker_role.oid, 'public', 'USAGE')",
        "pg_catalog.has_schema_privilege(worker_role.oid, 'public', 'USAGE')"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(/  -- The worker role is provisioned out of band\.[\s\S]*?  END IF;\r?\n(?=  -- PUBLIC has no table or sequence privileges)/, "")
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        /(-- The worker role is provisioned out of band\.[\s\S]*?)\)\s+OR EXISTS/,
        "$1) AND EXISTS"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        /(-- The worker role is provisioned out of band\.[\s\S]*?acl\.grantee = )worker_role\.oid/,
        "$1" + "0"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        "acl.grantee = worker_role.oid OR acl.grantee = 0",
        "acl.grantee = worker_role.oid AND acl.grantee = 0"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(
        "'SELECT', 'INSERT', 'UPDATE', 'REFERENCES'",
        "'SELECT', 'INSERT', 'UPDATE'"
      )
    )
  );
  assert.throws(() =>
    assertFailClosedWorkerPrivilegePreflight(
      sql.replace(/  -- Column ACLs are separate[\s\S]*?  END IF;\r?\n(?=  IF NOT EXISTS \()/, "")
    )
  );
  assert.match(sql, /current_user <> 'worksphere_migrator'/);
  assert.match(sql, /worksphere_worker must be LOGIN, NOINHERIT, NOSUPERUSER/);
  assert.match(sql, /FROM pg_catalog\.pg_auth_members AS membership[\s\S]*membership\.member = worker_role\.oid OR membership\.roleid = worker_role\.oid/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /claim_token = requested_claim_token/);
  assert.match(sql, /dead_lettered_at/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.notification_outbox[\s\S]*FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION[\s\S]*TO worksphere_worker/);
  assert.doesNotMatch(sql, /\bCREATE ROLE\b|\bALTER ROLE\b/i);
});

test("outbox bridge isolates poison rows, handles ack failures idempotently, and drains multi-batch stores", async () => {
  const validRow1 = {
    id: "99999999-9999-4999-8999-000000000010",
    organization_id: orgA,
    task_id: taskA,
    project_id: projA,
    recipient_user_id: userA,
    created_by_user_id: actorA,
    idempotency_key: `task:${taskA}:v5:task.assigned:${userA}`,
    event_type: "task.assigned",
    task_version: 5,
    event_data: { taskId: taskA, taskVersion: 5 }
  };
  const poisonRow = {
    id: "99999999-9999-4999-8999-000000000011",
    organization_id: "not-a-uuid",
    task_id: taskA,
    project_id: projA,
    recipient_user_id: userA,
    created_by_user_id: actorA,
    idempotency_key: "poison-1",
    event_type: "task.assigned",
    task_version: 1
  };
  const ackFailRow = {
    ...validRow1,
    id: "99999999-9999-4999-8999-000000000012",
    idempotency_key: `task:${taskA}:v6:task.updated:${userA}`,
    task_version: 6
  };

  const queue = new InMemoryQueueAdapter();
  const asyncQueue = {
    async enqueue(def) {
      await Promise.resolve();
      return queue.enqueue(def);
    }
  };
  const batches = [[poisonRow, ackFailRow], [validRow1], []];
  const permanentFailures = [];
  const ackErrors = [];
  const failedCalls = [];
  const forwarded = [];

  const bridge = new OutboxBridge({
    queueAdapter: asyncQueue,
    outboxStore: {
      async claimBatch() { return batches.shift() ?? []; },
      async markForwarded(id, jobId) {
        if (id === ackFailRow.id) {
          const err = new Error("ack db hiccup");
          err.code = "ACK_TIMEOUT";
          throw err;
        }
        forwarded.push({ id, jobId });
      },
      async markFailed(id, code, opts) { failedCalls.push({ id, code, opts }); },
      async markPermanentFailure(id, code) { permanentFailures.push({ id, code }); },
      async markAckError(id, code, jobId) { ackErrors.push({ id, code, jobId }); }
    }
  });

  const drained = await bridge.drainOutbox({ batchSize: 10, maxBatches: 5 });
  assert.equal(drained.length, 3);
  assert.deepEqual(permanentFailures, [{ id: poisonRow.id, code: "INVALID_JOB_PAYLOAD" }]);
  assert.equal(failedCalls.length, 0);
  assert.equal(ackErrors.length, 1);
  assert.equal(ackErrors[0].id, ackFailRow.id);
  assert.equal(ackErrors[0].code, "ACK_TIMEOUT");
  assert.equal(drained[1].status, "ack_failed");
  assert.equal(drained[1].enqueued, true);
  assert.equal(drained[2].status, "forwarded");
  assert.equal(forwarded.length, 1);

  // Replaying ackFailRow hits queue idempotency deduplication instead of duplicating the job
  const replay = queue.enqueue(outboxRowToJobDefinition(ackFailRow));
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.job.id, ackErrors[0].jobId);
});

test("reclaimStaleClaims recovers expired leases and shutdown keeps active claims until handlers stop", async () => {
  let clock = 1_764_800_000_000;
  const queue = new InMemoryQueueAdapter({ nowFn: () => clock });
  const staleJob = queue.enqueue(baseTaskJob({ idempotencyKey: "stale-1", maxAttempts: 2, backoffBaseMs: 500, availableAtMs: clock }));

  const claimed = queue.claimNext({ nowMs: clock });
  assert.equal(claimed.id, staleJob.job.id);
  assert.equal(queue.getJob(staleJob.job.id).state, "processing");

  // Not yet expired at +10s for 30s lease
  clock += 10_000;
  assert.equal(queue.reclaimStaleClaims({ leaseMs: 30_000, nowMs: clock }).length, 0);

  // Expired at +35s -> re-queued with LEASE_EXPIRED and backoff
  clock += 25_000;
  const reclaimed = queue.reclaimStaleClaims({ leaseMs: 30_000, nowMs: clock });
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].state, "queued");
  assert.equal(queue.getJob(staleJob.job.id).lastErrorCode, "LEASE_EXPIRED");

  // Re-claim after backoff -> exhausts maxAttempts on second lease expiration -> dead_lettered
  clock += 500;
  assert.equal(queue.claimNext({ nowMs: clock }).attemptCount, 2);
  clock += 30_000;
  const secondReclaim = queue.reclaimStaleClaims({ leaseMs: 30_000, nowMs: clock });
  assert.equal(secondReclaim[0].state, "dead_lettered");
  assert.equal(queue.listDeadLetters(orgA).length, 1);

  // A timed-out handler may still perform side effects, so shutdown must not release its claim.
  let releaseHang;
  let closeCount = 0;
  const closeQueue = queue.close.bind(queue);
  queue.close = () => {
    closeCount += 1;
    closeQueue();
  };
  const runner = new WorkerRunner({
    queueAdapter: queue,
    handlers: createJobHandlers({
      notificationSink: {
        deliver() {
          return new Promise((resolve) => { releaseHang = resolve; });
        }
      }
    }),
    nowFn: () => clock
  });
  const stuck = queue.enqueue(baseTaskJob({ idempotencyKey: "stuck-shutdown-1", availableAtMs: clock }));
  const inflight = runner.processOne();
  const shutdownResult = await runner.shutdown({ timeoutMs: 25 });
  assert.equal(shutdownResult.timedOut, true);
  assert.deepEqual(shutdownResult.releasedJobIds, []);
  assert.deepEqual(shutdownResult.pendingJobIds, [stuck.job.id]);
  assert.equal(queue.getJob(stuck.job.id).state, "processing");
  assert.equal(closeCount, 0);
  releaseHang?.({ delivered: true });
  await inflight;
  const drainedShutdown = await runner.shutdown({ timeoutMs: 25 });
  assert.deepEqual(drainedShutdown, {
    drained: true,
    timedOut: false,
    releasedJobIds: [],
    pendingJobIds: []
  });
  assert.equal(queue.getJob(stuck.job.id).state, "completed");
  assert.equal(closeCount, 1);
});

test("OutboxWorkerService runs outbox forwarding, worker execution, and graceful shutdown", async () => {
  const outboxId = "99999999-9999-4999-8999-000000000001";
  const claimToken = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
  const delivered = [];
  const logs = [];
  const acked = [];
  const outboxStore = {
    async claimBatch() {
      if (acked.length > 0) return [];
      return [{
        id: outboxId,
        claim_token: claimToken,
        organization_id: orgA,
        task_id: taskA,
        project_id: projA,
        recipient_user_id: userA,
        created_by_user_id: actorA,
        idempotency_key: "outbox-cycle-1",
        event_type: "task.assigned",
        task_version: 2,
        event_data: { status: "in_progress" },
        attempt_count: 1
      }];
    },
    async markForwarded(id, jobId, opts) {
      acked.push({ id, jobId, claimToken: opts?.claimToken });
      return true;
    },
    async markFailed() {
      throw new Error("should not fail");
    }
  };
  const sink = new InMemoryNotificationSink();
  const originalDeliver = sink.deliver.bind(sink);
  const service = createWorkerRuntime(
    loadWorkerRuntimeConfig({
      WORKSPHERE_WORKER_ENV: "test",
      WORKSPHERE_WORKER_ALLOW_INMEMORY: "1",
      WORKSPHERE_WORKER_POLL_INTERVAL_MS: "50",
      WORKSPHERE_WORKER_BATCH_LIMIT: "10",
      WORKSPHERE_WORKER_LEASE_SECONDS: "30"
    }),
    {
      outboxStore,
      handlers: createJobHandlers({
        notificationSink: {
          async deliver(entry) {
            delivered.push(entry);
            return originalDeliver(entry);
          }
        }
      }),
      logger: (entry) => logs.push(entry)
    }
  );
  assert.ok(service instanceof OutboxWorkerService);
  const cycle = await service.runCycle();
  assert.equal(cycle.skipped, false);
  assert.equal(cycle.forwarded.length, 1);
  assert.equal(cycle.processed.length, 1);
  assert.equal(acked.length, 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].organizationId, orgA);
  assert.ok(logs.some((entry) => entry.event === "outbox.cycle.completed"));
  const shutdown = await service.shutdown({ timeoutMs: 50 });
  assert.equal(shutdown.drained, true);
});

test("worker runtime configuration fails closed in production without required URLs or durable adapters", () => {
  assert.throws(
    () => loadWorkerRuntimeConfig({ WORKSPHERE_WORKER_ENV: "staging" }),
    WorkerConfigurationError
  );
  assert.throws(
    () => loadWorkerRuntimeConfig({
      WORKSPHERE_WORKER_ENV: "production",
      WORKSPHERE_WORKER_ALLOW_INMEMORY: "1"
    }),
    WorkerConfigurationError
  );
  assert.throws(
    () => loadWorkerRuntimeConfig({ WORKSPHERE_WORKER_ENV: "production" }),
    WorkerConfigurationError
  );
  const prodCfg = loadWorkerRuntimeConfig({
    WORKSPHERE_WORKER_ENV: "production",
    WORKSPHERE_WORKER_DATABASE_URL: "postgresql://worksphere_worker@127.0.0.1:5432/worksphere",
    WORKSPHERE_WORKER_REDIS_URL: "rediss://127.0.0.1:6379/0"
  });
  assert.equal(prodCfg.env, "production");
  assert.throws(() => createWorkerRuntime(prodCfg), WorkerConfigurationError);
  assert.throws(
    () => loadWorkerRuntimeConfig({
      WORKSPHERE_WORKER_ENV: "test",
      WORKSPHERE_WORKER_POLL_INTERVAL_MS: "5"
    }),
    WorkerConfigurationError
  );
});

test("buildPostgresOutboxStore wires injected pool, real pg.Pool, and worker restart resumes queued work", async () => {
  const ended = [];
  const store = await buildPostgresOutboxStore("postgresql://worksphere_worker@127.0.0.1:5432/worksphere", {
    poolFactory: () => ({ async query() { return { rows: [] }; }, async end() { ended.push(true); } }),
    leaseSeconds: 30
  });
  assert.ok(store instanceof PostgresOutboxStore);
  await store.close();
  assert.equal(ended.length, 1);

  const pgStore = await buildPostgresOutboxStore("postgresql://worksphere_worker@127.0.0.1:5432/worksphere");
  assert.ok(pgStore instanceof PostgresOutboxStore);
  await pgStore.close();

  // Simulate worker shutdown and fresh WorkerRunner restart on a shared queue.
  let clock = 5000;
  const queue = new InMemoryQueueAdapter({ nowFn: () => clock });
  const job = queue.enqueue(baseTaskJob({ idempotencyKey: "restart-resume-1", availableAtMs: clock }));
  const firstRunner = new WorkerRunner({
    queueAdapter: queue,
    handlers: createJobHandlers({ notificationSink: new InMemoryNotificationSink() }),
    nowFn: () => clock
  });
  const firstShutdown = await firstRunner.shutdown({ timeoutMs: 25 });
  assert.equal(firstShutdown.drained, true);
  assert.equal(queue.getJob(job.job.id).state, "queued");

  const secondRunner = new WorkerRunner({
    queueAdapter: queue,
    handlers: createJobHandlers({ notificationSink: new InMemoryNotificationSink() }),
    nowFn: () => clock
  });
  const outcome = await secondRunner.processOne();
  assert.equal(outcome.status, "completed");
  assert.equal(queue.getJob(job.job.id).state, "completed");
});

test("BullMqQueueAdapter enforces tenant-scoped deduplication, dead-letter filtering, and clean close", async () => {
  const stored = new Map();
  const capturedJobIds = [];
  let queueClosed = false;
  let redisQuit = false;
  class FakeRedis {
    constructor(url, options) {
      this.url = url;
      this.options = options;
    }
    async quit() {
      redisQuit = true;
    }
  }
  class FakeQueue {
    constructor(name, opts) {
      this.name = name;
      this.opts = opts;
    }
    async getJob(id) {
      return stored.get(id) ?? null;
    }
    async add(name, data, opts) {
      capturedJobIds.push(opts.jobId);
      assert.equal(opts.jobId.includes(":"), false, "BullMQ v5 prohibits colons in custom jobId");
      assert.equal(/^\d+$/.test(opts.jobId), false, "BullMQ custom jobId must never be numeric-only");
      assert.match(opts.jobId, /^ws_job_[0-9a-f]{64}$/);
      const record = { id: opts.jobId, name, data, attemptsMade: 0, failedReason: null };
      stored.set(opts.jobId, record);
      return record;
    }
    async getFailed() {
      return [
        { id: createBullMqJobId(orgA, "dlq-1"), name: "task.notification", data: { jobType: "task.notification", organizationId: orgA, idempotencyKey: "dlq-1" }, failedReason: "PERMANENT" },
        { id: createBullMqJobId(orgB, "dlq-2"), name: "task.notification", data: { jobType: "task.notification", organizationId: orgB, idempotencyKey: "dlq-2" }, failedReason: "PERMANENT" }
      ];
    }
    async close() {
      queueClosed = true;
    }
  }

  // Deterministic, cross-tenant isolated, colon-free, non-numeric, and strict input validation
  const idA1 = createBullMqJobId(orgA, "shared-key");
  const idA2 = createBullMqJobId(orgA.toUpperCase(), "shared-key");
  const idB1 = createBullMqJobId(orgB, "shared-key");
  assert.equal(idA1, idA2);
  assert.notEqual(idA1, idB1);
  assert.equal(idA1.includes(":"), false);
  assert.equal(/^\d+$/.test(idA1), false);
  assert.throws(() => createBullMqJobId("", "key"), JobValidationError);
  assert.throws(() => createBullMqJobId("not-a-uuid", "key"), JobValidationError);
  assert.throws(() => createBullMqJobId(orgA, ""), JobValidationError);
  assert.throws(() => createBullMqJobId(orgA, "   "), JobValidationError);
  assert.throws(() => createBullMqJobId(orgA, "x".repeat(256)), JobValidationError);

  const adapter = await buildBullMqQueueAdapter("rediss://127.0.0.1:6379/0", {
    RedisClass: FakeRedis,
    QueueClass: FakeQueue
  });
  assert.ok(adapter instanceof BullMqQueueAdapter);
  const first = await adapter.enqueue(baseTaskJob({ idempotencyKey: "bullmq-dedup-1" }));
  const dup = await adapter.enqueue(baseTaskJob({ idempotencyKey: "bullmq-dedup-1" }));
  const otherOrg = await adapter.enqueue(baseTaskJob({ organizationId: orgB, idempotencyKey: "bullmq-dedup-1" }));
  assert.equal(capturedJobIds.length, 2);
  assert.equal(capturedJobIds[0], createBullMqJobId(orgA, "bullmq-dedup-1"));
  assert.equal(capturedJobIds[1], createBullMqJobId(orgB, "bullmq-dedup-1"));
  assert.notEqual(capturedJobIds[0], capturedJobIds[1]);
  assert.equal(first.deduplicated, false);
  assert.equal(dup.deduplicated, true);
  assert.equal(otherOrg.deduplicated, false);
  const dlqA = await adapter.listDeadLetters(orgA);
  assert.equal(dlqA.length, 1);
  assert.equal(dlqA[0].organizationId, orgA);
  await adapter.close();
  assert.equal(queueClosed, true);
  assert.equal(redisQuit, true);
});

test("OutboxWorkerService coordinates BullMqQueueAdapter and createBullMqWorker and closes all resources", async () => {
  const stored = new Map();
  let workerClosed = false;
  let workerRedisQuit = false;
  let queueClosed = false;
  let queueRedisQuit = false;
  let storeClosed = false;
  class FakeRedis {
    constructor() {}
    async quit() {
      if (!queueRedisQuit) { queueRedisQuit = true; } else { workerRedisQuit = true; }
    }
  }
  class FakeQueue {
    async getJob(id) { return stored.get(id) ?? null; }
    async add(name, data, opts) { const rec = { id: opts.jobId, name, data }; stored.set(opts.jobId, rec); return rec; }
    async close() { queueClosed = true; }
  }
  class FakeBullWorker {
    constructor(name, processor) { this.name = name; this.processor = processor; }
    on() {}
    async close() { workerClosed = true; }
  }

  const outboxId = "99999999-9999-4999-8999-000000000002";
  const claimToken = "aaaaaaaa-aaaa-4aaa-8aaa-000000000002";
  let acked = false;
  const outboxStore = {
    async claimBatch() {
      if (acked) return [];
      return [{
        id: outboxId,
        claim_token: claimToken,
        organization_id: orgA,
        task_id: taskA,
        project_id: projA,
        recipient_user_id: userA,
        created_by_user_id: actorA,
        idempotency_key: "bullmq-outbox-cycle-1",
        event_type: "task.assigned",
        task_version: 1,
        event_data: { status: "todo" },
        attempt_count: 1
      }];
    },
    async markForwarded() { acked = true; return true; },
    async markFailed() { throw new Error("should not fail"); },
    async close() { storeClosed = true; }
  };

  const queueAdapter = await buildBullMqQueueAdapter("rediss://127.0.0.1:6379/0", {
    RedisClass: FakeRedis,
    QueueClass: FakeQueue
  });
  const handlers = createJobHandlers({ notificationSink: new InMemoryNotificationSink() });
  const bullmqWorker = createBullMqWorker("rediss://127.0.0.1:6379/0", {
    handlers,
    RedisClass: FakeRedis,
    WorkerClass: FakeBullWorker
  });
  const service = createWorkerRuntime(
    loadWorkerRuntimeConfig({
      WORKSPHERE_WORKER_ENV: "production",
      WORKSPHERE_WORKER_DATABASE_URL: "postgresql://worksphere_worker@127.0.0.1:5432/worksphere",
      WORKSPHERE_WORKER_REDIS_URL: "rediss://127.0.0.1:6379/0"
    }),
    { outboxStore, queueAdapter, bullmqWorker, handlers }
  );

  const cycle = await service.runCycle();
  assert.equal(cycle.forwarded.length, 1);
  assert.equal(cycle.processed.length, 0);
  assert.equal(acked, true);
  assert.equal(stored.has(createBullMqJobId(orgA, "bullmq-outbox-cycle-1")), true);

  await service.shutdown({ timeoutMs: 50 });
  assert.equal(workerClosed, true);
  assert.equal(queueClosed, true);
  assert.equal(storeClosed, true);
  assert.equal(queueRedisQuit, true);
  assert.equal(workerRedisQuit, true);
});

test("unconfigured task, invitation, and workflow handlers fail closed as retryable and never fake success", async () => {
  let clock = 10_000;
  const queue = new InMemoryQueueAdapter({ nowFn: () => clock });
  const readiness = getHandlerReadiness();
  assert.deepEqual(readiness, {
    "task.notification": false,
    "workflow.action": false,
    "invitation.notification": false,
    "webhook.delivery": false
  });

  const handlers = createJobHandlers();
  const runner = new WorkerRunner({ queueAdapter: queue, handlers, nowFn: () => clock });

  const taskJob = queue.enqueue(baseTaskJob({ idempotencyKey: "unconf-task-1", availableAtMs: clock, maxAttempts: 2 }));
  const wfJob = queue.enqueue({
    jobType: "workflow.action",
    organizationId: orgA,
    idempotencyKey: "unconf-wf-1",
    availableAtMs: clock,
    maxAttempts: 2,
    payload: {
      organizationId: orgA,
      action: "notify_assignees",
      resourceType: "task",
      resourceId: taskA
    }
  });
  const invJob = queue.enqueue({
    jobType: "invitation.notification",
    organizationId: orgA,
    idempotencyKey: "unconf-inv-1",
    availableAtMs: clock,
    maxAttempts: 2,
    payload: {
      organizationId: orgA,
      invitationId: inviteId,
      recipientEmail: "invitee@example.com",
      invitedRole: "member",
      invitedByUserId: actorA
    }
  });

  const outcomes = await runner.drain({ maxSteps: 10 });
  assert.equal(outcomes.length, 3);
  for (const outcome of outcomes) {
    assert.equal(outcome.status, "queued", "unconfigured handlers must schedule retry rather than complete or dead-letter on first attempt");
  }
  assert.equal(queue.getJob(taskJob.job.id).lastErrorCode, "NOTIFICATION_SINK_UNAVAILABLE");
  assert.equal(queue.getJob(wfJob.job.id).lastErrorCode, "WORKFLOW_EXECUTOR_UNAVAILABLE");
  assert.equal(queue.getJob(invJob.job.id).lastErrorCode, "INVITATION_DELIVERY_UNAVAILABLE");

  // Retry exhaustion dead-letters cleanly on attempt 2
  clock += 5000;
  const secondPass = await runner.drain({ maxSteps: 10 });
  assert.equal(secondPass.length, 3);
  for (const outcome of secondPass) {
    assert.equal(outcome.status, "dead_lettered");
  }
});

test("configured handlers require transport confirmation, enforce timeouts, and reject cross-tenant/token payloads", async () => {
  const logs = [];
  const handlers = createJobHandlers({
    timeoutMs: 50,
    notificationSink: {
      async deliver(event) {
        if (event.idempotencyKey === "unconfirmed-notif") return { delivered: false, duplicate: false };
        if (event.idempotencyKey === "stalled-notif") {
          return new Promise((resolve) => {
            const t = setTimeout(() => resolve({ delivered: true }), 250);
            t.unref?.();
          });
        }
        return { delivered: true, duplicate: false };
      }
    },
    invitationDispatcher: async (payload, job) => {
      if (payload.recipientEmail === "reject@example.com") return { queuedEmail: false };
      if (payload.recipientEmail === "ambiguous@example.com") return { accepted: true };
      if (payload.recipientEmail === "noreceipt@example.com") return { queuedEmail: true };
      if (payload.recipientEmail === "fake-provider@example.com") {
        return {
          delivered: true,
          provider: "in-memory",
          receiptId: `rcpt-${payload.invitationId}`,
          organizationId: payload.organizationId,
          invitationId: payload.invitationId,
          idempotencyKey: job.idempotencyKey
        };
      }
      if (payload.recipientEmail === "wrong-org@example.com") {
        return {
          delivered: true,
          provider: "ses-relay",
          receiptId: `rcpt-${payload.invitationId}`,
          organizationId: orgB,
          invitationId: payload.invitationId,
          idempotencyKey: job.idempotencyKey
        };
      }
      if (payload.recipientEmail === "wrong-invite@example.com") {
        return {
          delivered: true,
          provider: "ses-relay",
          receiptId: `rcpt-${payload.invitationId}`,
          organizationId: payload.organizationId,
          invitationId: "99999999-9999-4999-8999-999999999999",
          idempotencyKey: job.idempotencyKey
        };
      }
      if (payload.recipientEmail === "wrong-idem@example.com") {
        return {
          delivered: true,
          provider: "ses-relay",
          receiptId: `rcpt-${payload.invitationId}`,
          organizationId: payload.organizationId,
          invitationId: payload.invitationId,
          idempotencyKey: "stale-attempt-key"
        };
      }
      return {
        delivered: true,
        provider: "ses-relay",
        receiptId: `rcpt-${payload.invitationId}`,
        organizationId: payload.organizationId,
        invitationId: payload.invitationId,
        idempotencyKey: job.idempotencyKey
      };
    },
    workflowExecutor: async (payload) => {
      if (payload.action === "unconfirmed") return { executed: false };
      return { executed: true, action: payload.action };
    }
  });

  // Positive confirmations succeed
  const okNotif = await dispatchValidatedJob(baseTaskJob({ idempotencyKey: "ok-notif" }), handlers);
  assert.equal(okNotif.delivered, true);

  const okInv = await dispatchValidatedJob({
    jobType: "invitation.notification",
    organizationId: orgA,
    idempotencyKey: "ok-inv",
    payload: {
      organizationId: orgA,
      invitationId: inviteId,
      recipientEmail: "user@example.com",
      invitedRole: "member",
      invitedByUserId: actorA
    }
  }, handlers);
  assert.equal(okInv.delivered, true);
  assert.match(okInv.receiptId, /^rcpt-/);

  await assert.rejects(
    () => dispatchValidatedJob({
      jobType: "invitation.notification",
      organizationId: orgA,
      idempotencyKey: "ambig-inv",
      payload: {
        organizationId: orgA,
        invitationId: inviteId,
        recipientEmail: "ambiguous@example.com",
        invitedRole: "member",
        invitedByUserId: actorA
      }
    }, handlers),
    (err) => err.code === "INVITATION_DELIVERY_REJECTED" && err.retryable === true
  );
  await assert.rejects(
    () => dispatchValidatedJob({
      jobType: "invitation.notification",
      organizationId: orgA,
      idempotencyKey: "noreceipt-inv",
      payload: {
        organizationId: orgA,
        invitationId: inviteId,
        recipientEmail: "noreceipt@example.com",
        invitedRole: "member",
        invitedByUserId: actorA
      }
    }, handlers),
    (err) => err.code === "INVITATION_DELIVERY_REJECTED" && err.retryable === true
  );
  assert.equal(validateInvitationDeliveryReceipt({ accepted: true }), false);
  assert.equal(validateInvitationDeliveryReceipt({ queuedEmail: true }), false);
  assert.equal(validateInvitationDeliveryReceipt({ queuedEmail: true, receiptId: "q-123" }), false);
  assert.equal(validateInvitationDeliveryReceipt({ delivered: true, deliveryId: "d-123" }), false);
  assert.equal(
    validateInvitationDeliveryReceipt({
      delivered: true,
      provider: "mock",
      deliveryId: "d-123",
      organizationId: orgA,
      invitationId: inviteId,
      idempotencyKey: "k-1"
    }),
    false
  );
  assert.equal(
    validateInvitationDeliveryReceipt({
      queuedEmail: true,
      provider: "ses-relay",
      receiptId: "q-123",
      organizationId: orgA,
      invitationId: inviteId,
      idempotencyKey: "k-1"
    }),
    true
  );
  assert.equal(
    validateInvitationDeliveryReceipt(
      { delivered: true, provider: "ses-relay", receiptId: "r-1", organizationId: orgB, invitationId: inviteId, idempotencyKey: "k-1" },
      { organizationId: orgA, invitationId: inviteId, idempotencyKey: "k-1" }
    ),
    false
  );
  assert.equal(
    validateInvitationDeliveryReceipt(
      { delivered: true, provider: "ses-relay", receiptId: "r-1", organizationId: orgA, invitationId: inviteId, idempotencyKey: "k-1" },
      { organizationId: orgA, invitationId: inviteId, idempotencyKey: "k-1" }
    ),
    true
  );
  for (const mismatchEmail of ["fake-provider@example.com", "wrong-org@example.com", "wrong-invite@example.com", "wrong-idem@example.com"]) {
    await assert.rejects(
      () => dispatchValidatedJob({
        jobType: "invitation.notification",
        organizationId: orgA,
        idempotencyKey: `mismatch-${mismatchEmail}`,
        payload: {
          organizationId: orgA,
          invitationId: inviteId,
          recipientEmail: mismatchEmail,
          invitedRole: "member",
          invitedByUserId: actorA
        }
      }, handlers),
      (err) => err.code === "INVITATION_DELIVERY_REJECTED" && err.retryable === true
    );
  }

  const okWf = await dispatchValidatedJob({
    jobType: "workflow.action",
    organizationId: orgA,
    idempotencyKey: "ok-wf",
    payload: {
      organizationId: orgA,
      action: "archive_cleanup",
      resourceType: "task",
      resourceId: taskA
    }
  }, handlers);
  assert.equal(okWf.executed, true);

  // Unconfirmed results and timeouts fail with retryable=true
  await assert.rejects(
    () => dispatchValidatedJob(baseTaskJob({ idempotencyKey: "unconfirmed-notif" }), handlers),
    (err) => err.code === "NOTIFICATION_DELIVERY_REJECTED" && err.retryable === true
  );
  await assert.rejects(
    () => dispatchValidatedJob(baseTaskJob({ idempotencyKey: "stalled-notif" }), handlers),
    (err) => err.code === "NOTIFICATION_DELIVERY_TIMEOUT" && err.retryable === true
  );
  await assert.rejects(
    () => dispatchValidatedJob({
      jobType: "invitation.notification",
      organizationId: orgA,
      idempotencyKey: "rej-inv",
      payload: {
        organizationId: orgA,
        invitationId: inviteId,
        recipientEmail: "reject@example.com",
        invitedRole: "member",
        invitedByUserId: actorA
      }
    }, handlers),
    (err) => err.code === "INVITATION_DELIVERY_REJECTED" && err.retryable === true
  );
  await assert.rejects(
    () => dispatchValidatedJob({
      jobType: "workflow.action",
      organizationId: orgA,
      idempotencyKey: "rej-wf",
      payload: {
        organizationId: orgA,
        action: "unconfirmed",
        resourceType: "task",
        resourceId: taskA
      }
    }, handlers),
    (err) => err.code === "WORKFLOW_EXECUTION_FAILED" && err.retryable === true
  );

  // Sensitive invitation token and cross-tenant payload are rejected permanently
  await assert.rejects(
    () => dispatchValidatedJob({
      jobType: "invitation.notification",
      organizationId: orgA,
      idempotencyKey: "token-inv",
      payload: {
        organizationId: orgA,
        invitationId: inviteId,
        recipientEmail: "user@example.com",
        invitedRole: "member",
        invitedByUserId: actorA,
        invitationToken: "raw-secret-token"
      }
    }, handlers),
    (err) => err instanceof JobValidationError && err.retryable === false
  );
  await assert.rejects(
    () => dispatchValidatedJob({
      jobType: "task.notification",
      organizationId: orgA,
      idempotencyKey: "cross-tenant-1",
      payload: {
        organizationId: orgB,
        taskId: taskA,
        projectId: projA,
        recipientUserId: userA,
        actorUserId: actorA,
        eventType: "task.assigned",
        taskVersion: 1,
        summary: {}
      }
    }, handlers),
    (err) => err instanceof JobValidationError && err.retryable === false
  );

  const safeLog = sanitizeLogRecord({
    level: "info",
    event: "invitation.test",
    organizationId: orgA,
    invitationToken: "raw-secret-token",
    recipientEmail: "user@example.com"
  });
  assert.equal(safeLog.invitationToken, undefined);
  assert.equal(safeLog.recipientEmail, undefined);
  assert.equal(logs.length, 0);
});

test("createBullMqWorker wraps permanent errors as BullMQ UnrecoverableError and service.getReadiness() is truthful", async () => {
  const { UnrecoverableError } = await import("bullmq");
  let capturedProcessor = null;
  class FakeRedis {
    async quit() {}
  }
  class FakeBullWorker {
    constructor(_name, processor) { capturedProcessor = processor; }
    on() {}
    async close() {}
  }
  class FakeQueue {
    async add() { return { id: "x" }; }
    async close() {}
  }

  const handlers = createJobHandlers();
  const bullWorker = createBullMqWorker("rediss://127.0.0.1:6379/0", {
    handlers,
    RedisClass: FakeRedis,
    WorkerClass: FakeBullWorker
  });

  // Permanent validation/cross-tenant failure -> UnrecoverableError (no retry)
  await assert.rejects(
    () => capturedProcessor({ data: { jobType: "task.notification", organizationId: orgA, idempotencyKey: "bad-1", payload: {} } }),
    (err) => err instanceof UnrecoverableError
  );

  // Retryable unconfigured handler error -> NOT UnrecoverableError (enters BullMQ retry)
  await assert.rejects(
    () => capturedProcessor({ data: baseTaskJob({ idempotencyKey: "retryable-1" }) }),
    (err) => !(err instanceof UnrecoverableError) && err.retryable === true && err.code === "NOTIFICATION_SINK_UNAVAILABLE"
  );
  await bullWorker.close();

  const bullQueueAdapter = await buildBullMqQueueAdapter("rediss://127.0.0.1:6379/0", {
    RedisClass: FakeRedis,
    QueueClass: FakeQueue
  });
  const service = createWorkerRuntime(
    loadWorkerRuntimeConfig({
      WORKSPHERE_WORKER_ENV: "production",
      WORKSPHERE_WORKER_DATABASE_URL: "postgresql://worksphere_worker@127.0.0.1:5432/worksphere",
      WORKSPHERE_WORKER_REDIS_URL: "rediss://127.0.0.1:6379/0"
    }),
    {
      outboxStore: { async claimBatch() { return []; }, async markForwarded() {}, async markFailed() {} },
      queueAdapter: bullQueueAdapter,
      handlers
    }
  );
  assert.deepEqual(service.getReadiness(), {
    env: "production",
    databaseConfigured: true,
    redisConfigured: true,
    outboxStoreConfigured: true,
    durableQueueConfigured: true,
    handlers: {
      "task.notification": false,
      "workflow.action": false,
      "invitation.notification": false,
      "webhook.delivery": false
    }
  });
});

test("timeout aborts AbortSignal-aware transports, marks uninterruptible timeouts uncertain, and preserves idempotency across retries", async () => {
  let abortedObserved = false;
  let continuedAfterAbort = false;
  const seenKeys = [];
  let clock = 20_000;
  const queue = new InMemoryQueueAdapter({ nowFn: () => clock });

  const abortAwareHandlers = createJobHandlers({
    timeoutMs: 50,
    notificationSink: {
      async deliver(event, { signal }) {
        seenKeys.push(event.idempotencyKey);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (!signal.aborted) {
              continuedAfterAbort = true;
              resolve({ delivered: true, duplicate: false });
            }
          }, 200);
          timer.unref?.();
          signal.addEventListener("abort", () => {
            abortedObserved = true;
            clearTimeout(timer);
            reject(signal.reason);
          }, { once: true });
        });
      }
    }
  });

  const runner = new WorkerRunner({ queueAdapter: queue, handlers: abortAwareHandlers, nowFn: () => clock });
  const job = queue.enqueue(baseTaskJob({ idempotencyKey: "abort-retry-1", availableAtMs: clock, maxAttempts: 2 }));
  const firstOutcome = await runner.processOne();
  assert.equal(firstOutcome.status, "queued");
  assert.equal(abortedObserved, true);
  assert.equal(continuedAfterAbort, false);
  assert.equal(queue.getJob(job.job.id).lastErrorCode, "NOTIFICATION_DELIVERY_TIMEOUT");

  // Second attempt preserves identical idempotencyKey; uninterruptible adapter marks outcomeUncertain=true
  let lateResolved = false;
  const uninterruptibleHandlers = createJobHandlers({
    timeoutMs: 50,
    notificationSink: {
      async deliver(event) {
        seenKeys.push(event.idempotencyKey);
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            lateResolved = true;
            resolve({ delivered: true, duplicate: false });
          }, 120);
          timer.unref?.();
        });
      }
    }
  });
  await assert.rejects(
    () => dispatchValidatedJob(baseTaskJob({ idempotencyKey: "abort-retry-1" }), uninterruptibleHandlers),
    (err) => err.code === "NOTIFICATION_DELIVERY_TIMEOUT" && err.cancellationRequested === true && err.outcomeUncertain === true && err.retryable === true
  );
  assert.deepEqual(seenKeys, ["abort-retry-1", "abort-retry-1"]);
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.equal(lateResolved, true);
  // Late completion on the timed-out job cannot mark the released/queued job completed
  assert.equal(queue.getJob(job.job.id).state, "queued");
});

test("createBullMqWorker rejects timed-out attempts for retry preserving idempotencyKey and ignores late resolution/rejection safely", async () => {
  const { UnrecoverableError } = await import("bullmq");
  let capturedProcessor = null;
  class FakeRedis {
    async quit() {}
  }
  class FakeBullWorker {
    constructor(_name, processor) { capturedProcessor = processor; }
    on() {}
    async close() {}
  }

  const seenIdempotencyKeys = [];
  let attemptCount = 0;
  let lateResolved = false;
  let lateRejected = false;
  const unhandledErrors = [];
  const onUnhandled = (err) => {
    unhandledErrors.push(err);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const handlers = createJobHandlers({
      timeoutMs: 50,
      notificationSink: {
        async deliver(event) {
          attemptCount += 1;
          seenIdempotencyKeys.push(event.idempotencyKey);
          if (attemptCount === 1) {
            return new Promise((resolve) => {
              const t = setTimeout(() => {
                lateResolved = true;
                resolve({ delivered: true, duplicate: false });
              }, 110);
              t.unref?.();
            });
          }
          if (attemptCount === 2) {
            return new Promise((_resolve, reject) => {
              const t = setTimeout(() => {
                lateRejected = true;
                reject(new Error("late failure after BullMQ attempt timeout"));
              }, 110);
              t.unref?.();
            });
          }
          return { delivered: true, duplicate: false };
        }
      }
    });

    const bullWorker = createBullMqWorker("rediss://127.0.0.1:6379/0", {
      handlers,
      RedisClass: FakeRedis,
      WorkerClass: FakeBullWorker
    });

    const jobData = baseTaskJob({ idempotencyKey: "bullmq-late-safety-1" });
    let attempt1SettledAs = null;
    await assert.rejects(
      async () => {
        try {
          await capturedProcessor({ id: "bull-job-1", data: jobData, attemptsMade: 0 });
          attempt1SettledAs = "resolved";
        } catch (err) {
          attempt1SettledAs = "rejected";
          throw err;
        }
      },
      (err) => !(err instanceof UnrecoverableError) && err.code === "NOTIFICATION_DELIVERY_TIMEOUT" && err.retryable === true && err.outcomeUncertain === true && err.cancellationRequested === true
    );
    assert.equal(attempt1SettledAs, "rejected");

    await assert.rejects(
      () => capturedProcessor({ id: "bull-job-1", data: jobData, attemptsMade: 1 }),
      (err) => !(err instanceof UnrecoverableError) && err.code === "NOTIFICATION_DELIVERY_TIMEOUT" && err.retryable === true && err.outcomeUncertain === true
    );

    const retrySuccess = await capturedProcessor({ id: "bull-job-1", data: jobData, attemptsMade: 2 });
    assert.equal(retrySuccess.delivered, true);
    assert.deepEqual(seenIdempotencyKeys, [
      "bullmq-late-safety-1",
      "bullmq-late-safety-1",
      "bullmq-late-safety-1"
    ]);

    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal(lateResolved, true);
    assert.equal(lateRejected, true);
    assert.equal(attempt1SettledAs, "rejected");
    assert.equal(unhandledErrors.length, 0);

    await bullWorker.close();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("OutboxBridge survives claim-loss during ack/failure recording without aborting remaining batch rows", async () => {
  const rowLostAck = {
    id: "99999999-9999-4999-8999-000000000101",
    organization_id: orgA,
    task_id: taskA,
    project_id: projA,
    recipient_user_id: userA,
    created_by_user_id: actorA,
    idempotency_key: "claim-lost-ack-1",
    event_type: "task.assigned",
    task_version: 1,
    attempt_count: 1,
    claim_token: "11111111-1111-4111-8111-000000000001"
  };
  const rowLostFail = {
    ...rowLostAck,
    id: "99999999-9999-4999-8999-000000000102",
    organization_id: "bad-org",
    idempotency_key: "claim-lost-fail-2"
  };
  const rowHealthy = {
    ...rowLostAck,
    id: "99999999-9999-4999-8999-000000000103",
    idempotency_key: "healthy-3"
  };

  const queue = new InMemoryQueueAdapter();
  const forwarded = [];
  const claimLostErr = Object.assign(new Error("Outbox claim lost."), {
    code: "OUTBOX_CLAIM_LOST",
    retryable: false
  });
  const bridge = new OutboxBridge({
    queueAdapter: queue,
    outboxStore: {
      async claimBatch() { return [rowLostAck, rowLostFail, rowHealthy]; },
      async markForwarded(id) {
        if (id === rowLostAck.id) throw claimLostErr;
        forwarded.push(id);
      },
      async markFailed() { throw claimLostErr; },
      async markPermanentFailure() { throw claimLostErr; },
      async markAckError() { throw claimLostErr; }
    }
  });

  const batch = await bridge.forwardBatch({ limit: 10 });
  assert.equal(batch.length, 3);
  assert.equal(batch[0].status, "ack_failed");
  assert.equal(batch[0].errorCode, "OUTBOX_CLAIM_LOST");
  assert.equal(batch[0].ackErrorRecordCode, "OUTBOX_CLAIM_LOST");
  assert.equal(batch[1].status, "claim_lost");
  assert.equal(batch[1].storeErrorCode, "OUTBOX_CLAIM_LOST");
  assert.equal(batch[2].status, "forwarded");
  assert.deepEqual(forwarded, [rowHealthy.id]);
});

test("runtime entrypoint (npm start / Docker CMD) executes worker startup configuration fail-closed", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");
  const runtimePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/runtime.js");

  assert.throws(
    () => execFileSync(process.execPath, [runtimePath], {
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }),
    (err) => err.status === 1 && /WORKSPHERE_WORKER_ENV must be explicitly set/.test(err.stderr)
  );
});

test("runWorkerPreflight checks PostgreSQL/Redis reachability and 0010 outbox contract read-only without leaking secrets", async () => {
  const { runWorkerPreflight } = await import("../src/preflight.js");
  const { sanitizeWorkerErrorText } = await import("../src/runtime.js");

  const secretPgUrl = "postgresql://worksphere_worker:workerpgsecret@db.example.test:5432/neondb";
  const secretRedisUrl = "rediss://default:workerredissecret@redis.example.test:6379/0";

  assert.equal(
    sanitizeWorkerErrorText(`connect failed for ${secretPgUrl} and user:rawpw@host password=kvpw`),
    "connect failed for <redacted-url> and <redacted-credentials> password=<redacted>"
  );

  const missing = await runWorkerPreflight({ environ: { WORKSPHERE_WORKER_ENV: "development" } });
  assert.equal(missing.ok, false);
  assert.equal(missing.report.status, "not_configured");
  assert.equal(missing.report.stage, "config");
  assert.equal(missing.report.dependencyReachabilityOnly, true);
  assert.equal(missing.report.queueProcessingVerified, false);

  const queries = [];
  const allColumns = [
    "id", "organization_id", "task_id", "project_id", "recipient_user_id",
    "created_by_user_id", "idempotency_key", "event_type", "task_version",
    "event_data", "created_at", "available_at", "attempt_count", "max_attempts",
    "claimed_until", "claim_token", "delivered_at", "dead_lettered_at",
    "forwarded_job_id", "last_error_code"
  ];
  const allFunctions = [
    "public.claim_notification_outbox(integer,integer)",
    "public.mark_outbox_delivered(uuid,uuid,text)",
    "public.mark_outbox_retry(uuid,uuid,text,bigint)",
    "public.mark_outbox_dead_letter(uuid,uuid,text)",
    "public.mark_outbox_ack_error(uuid,uuid,text,text)"
  ];

  const allAttachFunctions = [
    "public.claim_attachment_cleanup(integer,integer)",
    "public.complete_attachment_cleanup(uuid,uuid)",
    "public.retry_attachment_cleanup(uuid,uuid,text)"
  ];

  function makeFakePgPool(
    connectedRole = "worksphere_worker",
    {
      directTableAccessRevoked = true,
      attachCanExecute = true,
      rateLimitCanExecute = true
    } = {}
  ) {
    const fakeClient = {
      async query(sql, params) {
        const normalized = String(sql).replace(/\s+/g, " ").trim();
        queries.push(normalized);
        if (normalized.includes("current_database()")) {
          return { rows: [{ database_name: "neondb", connected_role: connectedRole, server_version: "PostgreSQL 18.7" }] };
        }
        if (normalized.includes("direct_table_access_revoked")) {
          return { rows: [{ present: true, direct_table_access_revoked: directTableAccessRevoked }] };
        }
        if (normalized.includes("FROM pg_catalog.pg_attribute")) {
          return { rows: allColumns.map((attname) => ({ attname })) };
        }
        if (normalized.includes("has_function_privilege") && normalized.includes("unnest")) {
          const list = Array.isArray(params?.[0]) ? params[0] : [];
          if (list.some((sig) => sig.includes("claim_attachment_cleanup"))) {
            return { rows: allAttachFunctions.map((fn_sig) => ({ fn_sig, exists: true, can_execute: attachCanExecute })) };
          }
          return { rows: allFunctions.map((fn_sig) => ({ fn_sig, exists: true, can_execute: true })) };
        }
        if (normalized.includes("attachments_revoked")) {
          return { rows: [{ attachments_revoked: true, attachment_events_revoked: true }] };
        }
        if (normalized.includes("schema_usage")) {
          return {
            rows: [{
              schema_usage: true,
              fn_exists: true,
              can_execute: rateLimitCanExecute,
              buckets_revoked: true
            }]
          };
        }
        return { rows: [] };
      },
      release() {}
    };
    return {
      on() {},
      connect: async () => fakeClient,
      end: async () => {}
    };
  }

  const baseEnv = {
    WORKSPHERE_WORKER_ENV: "production",
    WORKSPHERE_WORKER_DATABASE_URL: secretPgUrl,
    WORKSPHERE_WORKER_REDIS_URL: secretRedisUrl
  };

  // Standard Redis 7+ with AOF enabled + worksphere_worker -> pass & durabilityVerified=true
  let preflightTlsOptions;
  const okRes = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async (_url, options) => {
      preflightTlsOptions = options;
      return makeFakePgPool("worksphere_worker");
    },
    redisFactory: async () => ({
      on() {},
      async ping() { return "PONG"; },
      async info(section) {
        if (section === "server") return "redis_version:7.2.5\r\n";
        if (section === "persistence") return "aof_enabled:1\r\n";
        return "";
      },
      async quit() {}
    })
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.report.status, "pass");
  assert.equal(okRes.report.postgres.database, "neondb");
  assert.equal(okRes.report.postgres.role, "worksphere_worker");
  assert.equal(okRes.report.postgres.roleMatches, true);
  assert.equal(okRes.report.postgres.serverVersion, "PostgreSQL 18.7");
  assert.equal(preflightTlsOptions.ssl.rejectUnauthorized, true);
  assert.equal(preflightTlsOptions.ssl.servername, "db.example.test");
  assert.equal(okRes.report.postgres.outboxTablePresent, true);
  assert.equal(okRes.report.postgres.directTableAccessRevoked, true);
  assert.equal(okRes.report.postgres.maintenanceContracts.attachments0015.ok, true);
  assert.equal(okRes.report.postgres.maintenanceContracts.rateLimit0016.ok, true);
  assert.deepEqual(okRes.report.postgres.missingColumns, []);
  assert.deepEqual(okRes.report.postgres.missingFunctions, []);
  assert.deepEqual(okRes.report.postgres.unprivilegedFunctions, []);
  assert.equal(okRes.report.redis.ping, "PONG");
  assert.equal(okRes.report.redis.versionCheck.status, "pass");
  assert.equal(okRes.report.redis.versionCheck.version, "7.2.5");
  assert.equal(okRes.report.redis.aofCheck.status, "pass");
  assert.equal(okRes.report.redis.aofCheck.aofEnabled, true);
  assert.equal(okRes.report.redis.durabilityVerified, true);
  assert.equal(okRes.report.dependencyReachabilityOnly, true);
  assert.equal(okRes.report.queueProcessingVerified, false);
  assert.equal(okRes.report.endToEndDeliveryVerified, false);
  assert.equal(queries[0], "BEGIN READ ONLY");
  assert.equal(queries[queries.length - 1], "ROLLBACK");
  assert.ok(!queries.some((q) => q.includes("SELECT * FROM public.claim_notification_outbox")));
  assert.ok(!queries.some((q) => q.includes("SELECT * FROM public.claim_attachment_cleanup")));
  assert.ok(!queries.some((q) => q.includes("SELECT worksphere_rate_limit.prune_expired_rate_limits")));

  const serializedOk = JSON.stringify(okRes.report);
  assert.ok(!serializedOk.includes("workerpgsecret"));
  assert.ok(!serializedOk.includes("workerredissecret"));

  // Wrong DB role (e.g. neondb_owner / worksphere_app) -> fails closed
  const wrongRoleRes = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async () => makeFakePgPool("neondb_owner"),
    redisFactory: async () => ({
      async ping() { return "PONG"; },
      async info(section) { return section === "server" ? "redis_version:7.2.5\r\n" : "aof_enabled:1\r\n"; },
      async quit() {}
    })
  });
  assert.equal(wrongRoleRes.ok, false);
  assert.equal(wrongRoleRes.report.postgres.roleMatches, false);
  assert.equal(wrongRoleRes.report.postgres.status, "fail");

  // Direct table privilege still granted to worker role -> fails least-privilege preflight
  const broadPrivRes = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async () => makeFakePgPool("worksphere_worker", { directTableAccessRevoked: false }),
    redisFactory: async () => ({
      async ping() { return "PONG"; },
      async info(section) { return section === "server" ? "redis_version:7.2.5\r\n" : "aof_enabled:1\r\n"; },
      async quit() {}
    })
  });
  assert.equal(broadPrivRes.ok, false);
  assert.equal(broadPrivRes.report.postgres.directTableAccessRevoked, false);

  // Redis < 7 or AOF explicitly disabled -> fail
  const oldRedisRes = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async () => makeFakePgPool("worksphere_worker"),
    redisFactory: async () => ({
      async ping() { return "PONG"; },
      async info(section) { return section === "server" ? "redis_version:6.2.14\r\n" : "aof_enabled:0\r\n"; },
      async quit() {}
    })
  });
  assert.equal(oldRedisRes.ok, false);
  assert.equal(oldRedisRes.report.redis.versionCheck.status, "fail");
  assert.equal(oldRedisRes.report.redis.aofCheck.status, "fail");
  assert.equal(oldRedisRes.report.redis.durabilityVerified, false);

  // Managed Redis provider restricting INFO/CONFIG -> unsupported (unknown/unverified), never falsely claims AOF enabled
  const restrictedRedisRes = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async () => makeFakePgPool("worksphere_worker"),
    redisFactory: async () => ({
      async ping() { return "PONG"; },
      async info() { throw new Error("NOPERM this user has no permissions to run the 'info' command"); },
      async config() { throw new Error("ERR unknown command 'CONFIG'"); },
      async quit() {}
    })
  });
  assert.equal(restrictedRedisRes.ok, true);
  assert.equal(restrictedRedisRes.report.redis.versionCheck.status, "unsupported");
  assert.equal(restrictedRedisRes.report.redis.versionCheck.state, "unknown/unverified");
  assert.equal(restrictedRedisRes.report.redis.aofCheck.status, "unsupported");
  assert.equal(restrictedRedisRes.report.redis.aofCheck.state, "unknown/unverified");
  assert.equal(restrictedRedisRes.report.redis.aofCheck.aofEnabled, null);
  assert.equal(restrictedRedisRes.report.redis.durabilityVerified, false);

  const failRes = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async () => ({
      connect: async () => { throw new Error(`Connection failed for ${secretPgUrl}`); },
      end: async () => {}
    }),
    redisFactory: async () => ({
      async ping() { throw new Error(`Redis failed for ${secretRedisUrl}`); },
      async quit() {}
    })
  });
  assert.equal(failRes.ok, false);
  const serializedFail = JSON.stringify(failRes.report);
  assert.ok(!serializedFail.includes("workerpgsecret"));
  assert.ok(!serializedFail.includes("workerredissecret"));
  assert.ok(serializedFail.includes("<redacted-url>"));

  const missing0015Res = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async () => makeFakePgPool("worksphere_worker", { attachCanExecute: false }),
    redisFactory: async () => ({
      async ping() { return "PONG"; },
      async info(section) { return section === "server" ? "redis_version:7.2.5\r\n" : "aof_enabled:1\r\n"; },
      async quit() {}
    })
  });
  assert.equal(missing0015Res.ok, false);
  assert.equal(missing0015Res.report.postgres.maintenanceContracts.attachments0015.ok, false);

  const missing0016Res = await runWorkerPreflight({
    environ: baseEnv,
    pgPoolFactory: async () => makeFakePgPool("worksphere_worker", { rateLimitCanExecute: false }),
    redisFactory: async () => ({
      async ping() { return "PONG"; },
      async info(section) { return section === "server" ? "redis_version:7.2.5\r\n" : "aof_enabled:1\r\n"; },
      async quit() {}
    })
  });
  assert.equal(missing0016Res.ok, false);
  assert.equal(missing0016Res.report.postgres.maintenanceContracts.rateLimit0016.ok, false);
});

test("PostgresMaintenanceStore executes 0015/0016 worker-only functions safely and fails closed without storage", async () => {
  const {
    PostgresMaintenanceStore,
    OutboxWorkerService,
    OutboxBridge,
    WorkerRunner,
    InMemoryQueueAdapter,
    createJobHandlers
  } = await import("../src/index.js");

  assert.throws(() => new PostgresMaintenanceStore({ pool: { query() {} }, attachmentCleanupLimit: 101 }), RangeError);
  assert.throws(() => new PostgresMaintenanceStore({ pool: { query() {} }, attachmentLeaseSeconds: 10 }), RangeError);
  assert.throws(() => new PostgresMaintenanceStore({ pool: { query() {} }, rateLimitPruneBatchSize: 1001 }), RangeError);

  const queries = [];
  const att1 = "11111111-1111-4111-8111-111111111101";
  const att2 = "11111111-1111-4111-8111-111111111102";
  const tok1 = "22222222-2222-4222-8222-222222222201";
  const tok2 = "22222222-2222-4222-8222-222222222202";

  const pool = {
    async query(sql, params) {
      const normalized = String(sql).replace(/\s+/g, " ").trim();
      queries.push({ sql: normalized, params });
      if (normalized.includes("worksphere_rate_limit.prune_expired_rate_limits")) {
        return { rows: [{ deleted_count: 14 }] };
      }
      if (normalized.includes("public.claim_attachment_cleanup")) {
        return {
          rows: [
            { attachment_id: att1, storage_key: "org/a/ok.bin", claim_token: tok1, lifecycle_state: "deleted" },
            { attachment_id: att2, storage_key: "org/a/fail.bin", claim_token: tok2, lifecycle_state: "pending" }
          ]
        };
      }
      return { rows: [{ completed: true, scheduled: true }] };
    },
    async end() {}
  };

  const store = new PostgresMaintenanceStore({
    pool,
    attachmentCleanupLimit: 10,
    attachmentLeaseSeconds: 120,
    rateLimitPruneBatchSize: 200
  });

  // Fail closed when storage provider is unconfigured -> zero SQL executed
  const unconfiguredCleanup = await store.processAttachmentCleanupBatch();
  assert.deepEqual(unconfiguredCleanup, {
    configured: false,
    claimed: 0,
    completed: 0,
    retryScheduled: 0,
    leaseLost: 0
  });
  assert.equal(queries.length, 0);

  // 0016 rate-limit prune calls only the granted function
  const pruned = await store.pruneExpiredRateLimits();
  assert.deepEqual(pruned, { deletedCount: 14 });
  assert.equal(queries[0].sql, "SELECT worksphere_rate_limit.prune_expired_rate_limits($1) AS deleted_count");
  assert.deepEqual(queries[0].params, [200]);

  // 0015 attachment cleanup deletes via storage adapter, completes ok items, retries failures without leaking path/error
  const storage = {
    async delete(key) {
      if (key.includes("fail")) {
        throw new Error("/secret/filesystem/path/credential EACCES");
      }
      return true;
    }
  };
  const cleanupSummary = await store.processAttachmentCleanupBatch({ storage });
  assert.deepEqual(cleanupSummary, {
    configured: true,
    claimed: 2,
    completed: 1,
    retryScheduled: 1,
    leaseLost: 0,
    retryFailed: 0
  });
  assert.equal(queries[1].sql, "SELECT * FROM public.claim_attachment_cleanup($1, $2)");
  assert.deepEqual(queries[1].params, [10, 120]);
  assert.equal(queries[2].sql, "SELECT public.complete_attachment_cleanup($1, $2) AS completed");
  assert.deepEqual(queries[2].params, [att1, tok1]);
  assert.equal(queries[3].sql, "SELECT public.retry_attachment_cleanup($1, $2, $3) AS scheduled");
  assert.deepEqual(queries[3].params, [att2, tok2, "STORAGE_DELETE_FAILED"]);
  assert.ok(!JSON.stringify(queries).includes("/secret/filesystem/path/credential"));
  assert.ok(queries.every((q) => !/\b(?:SELECT|UPDATE|DELETE)\b[\s\S]*\b(?:public\.attachments|worksphere_rate_limit\.rate_limit_buckets)\b/i.test(q.sql)));

  // Wired into OutboxWorkerService: runs rate-limit prune safely while keeping unconfigured attachment cleanup disabled
  const queue = new InMemoryQueueAdapter();
  const service = new OutboxWorkerService({
    outboxBridge: new OutboxBridge({
      queueAdapter: queue,
      outboxStore: { async claimBatch() { return []; }, async markForwarded() {}, async markFailed() {} }
    }),
    workerRunner: new WorkerRunner({ queueAdapter: queue, handlers: createJobHandlers() }),
    queueAdapter: queue,
    maintenanceStore: store
  });
  assert.deepEqual(service.getMaintenanceReadiness(), {
    rateLimitPruneConfigured: true,
    attachmentCleanupConfigured: false
  });
  const cycle = await service.runCycle();
  assert.equal(cycle.maintenance.rateLimitPrunedCount, 14);
  assert.equal(cycle.maintenance.attachmentCleanup, null);

  // Per-item retry_attachment_cleanup failure does not abort subsequent claimed items
  const partialFailPool = {
    async query(sql, params) {
      const normalized = String(sql).replace(/\s+/g, " ").trim();
      if (normalized.includes("public.claim_attachment_cleanup")) {
        return {
          rows: [
            { attachment_id: att1, storage_key: "org/a/fail-retry.bin", claim_token: tok1, lifecycle_state: "deleted" },
            { attachment_id: att2, storage_key: "org/a/ok-after.bin", claim_token: tok2, lifecycle_state: "deleted" }
          ]
        };
      }
      if (normalized.includes("public.retry_attachment_cleanup")) {
        throw new Error("db timeout on retry");
      }
      if (normalized.includes("public.complete_attachment_cleanup")) {
        assert.deepEqual(params, [att2, tok2]);
        return { rows: [{ completed: true }] };
      }
      return { rows: [] };
    }
  };
  const partialStore = new PostgresMaintenanceStore({ pool: partialFailPool });
  const partialSummary = await partialStore.processAttachmentCleanupBatch({
    storage: {
      async delete(key) { return !key.includes("fail-retry"); }
    }
  });
  assert.deepEqual(partialSummary, {
    configured: true,
    claimed: 2,
    completed: 1,
    retryScheduled: 0,
    leaseLost: 0,
    retryFailed: 1
  });
});

test("OutboxWorkerService.shutdown closes queue, outbox, and separate maintenance pools on drain timeout and attaches pool error handlers", async () => {
  const { EventEmitter } = await import("node:events");
  const {
    OutboxWorkerService,
    OutboxBridge,
    InMemoryQueueAdapter,
    buildPostgresOutboxStore,
    buildPostgresMaintenanceStore
  } = await import("../src/index.js");

  // Verify pool error listeners prevent crashes on idle disconnects
  const outboxPool = Object.assign(new EventEmitter(), { query: async () => ({ rows: [] }), end: async () => {} });
  const maintPool = Object.assign(new EventEmitter(), { query: async () => ({ rows: [] }), end: async () => {} });
  await buildPostgresOutboxStore("postgresql://worksphere_worker@127.0.0.1:5432/neondb", {
    poolFactory: async () => outboxPool
  });
  await buildPostgresMaintenanceStore("postgresql://worksphere_worker@127.0.0.1:5432/neondb", {
    poolFactory: async () => maintPool
  });
  assert.equal(outboxPool.listenerCount("error"), 1);
  assert.equal(maintPool.listenerCount("error"), 1);
  outboxPool.emit("error", new Error("idle disconnect"));
  maintPool.emit("error", new Error("idle disconnect"));

  const closed = [];
  const queue = new InMemoryQueueAdapter();
  const origClose = queue.close.bind(queue);
  queue.close = async () => {
    closed.push("queue");
    origClose();
  };

  const svc = new OutboxWorkerService({
    outboxBridge: new OutboxBridge({
      queueAdapter: queue,
      outboxStore: {
        async claimBatch() { return []; },
        async markForwarded() {},
        async markFailed() {},
        async close() { closed.push("outboxStore"); }
      }
    }),
    workerRunner: {
      async drain() { return []; },
      async shutdown() { return { drained: false, timedOut: true, releasedJobIds: [], pendingJobIds: ["j1"] }; }
    },
    queueAdapter: queue,
    bullmqWorker: { async close() { closed.push("bullmqWorker"); } },
    maintenanceStore: {
      _pool: maintPool,
      async close() { closed.push("maintenanceStore"); }
    }
  });

  const result = await svc.shutdown({ timeoutMs: 25 });
  assert.equal(result.timedOut, true);
  assert.deepEqual(closed, ["bullmqWorker", "queue", "outboxStore", "maintenanceStore"]);
});

test("PostgresOutboxStore rejects stale claim tokens across delivered, retry, ack_error, and dead_letter transitions", async () => {
  const outboxId = "99999999-9999-4999-8999-000000000201";
  const staleToken = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const store = new PostgresOutboxStore({
    pool: {
      async query(sql) {
        if (String(sql).includes("mark_outbox_retry")) {
          return { rows: [{ result: "claim_lost" }] };
        }
        return { rows: [{ updated: false }] };
      }
    }
  });

  await assert.rejects(
    () => store.markForwarded(outboxId, "job-1", { claimToken: staleToken }),
    (err) => err.code === "OUTBOX_CLAIM_LOST" && err.retryable === false
  );
  await assert.rejects(
    () => store.markFailed(outboxId, "UPSTREAM_503", { retryable: true, claimToken: staleToken, attemptCount: 1 }),
    (err) => err.code === "OUTBOX_CLAIM_LOST" && err.retryable === false
  );
  await assert.rejects(
    () => store.markPermanentFailure(outboxId, "BAD_PAYLOAD", { claimToken: staleToken }),
    (err) => err.code === "OUTBOX_CLAIM_LOST" && err.retryable === false
  );
  await assert.rejects(
    () => store.markAckError(outboxId, "ACK_TIMEOUT", "job-1", { claimToken: staleToken }),
    (err) => err.code === "OUTBOX_CLAIM_LOST" && err.retryable === false
  );
});
