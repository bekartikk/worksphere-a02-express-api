import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  InMemoryNotificationSink,
  InMemoryQueueAdapter,
  JobValidationError,
  OutboxBridge,
  PermanentJobError,
  WorkerRunner,
  computeBackoffDelayMs,
  createJobHandlers,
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
