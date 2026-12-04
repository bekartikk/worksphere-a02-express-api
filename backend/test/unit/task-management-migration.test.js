import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations");

const policyFields = ["permissive", "roles", "cmd", "qual", "with_check"];
const baselinePolicy = Object.freeze({
  schema: "public", table: "organizations", name: "organizations_member_read",
  permissive: "PERMISSIVE", roles: ["worksphere_app"], cmd: "SELECT",
  qual: "(id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid AND worksphere_auth.is_current_member(id))",
  with_check: null
});

function policySetMatches(expected, actual) {
  if (expected.length !== actual.length) return false;
  const key = (policy) => `${policy.schema}.${policy.table}.${policy.name}`;
  const actualByKey = new Map(actual.map((policy) => [key(policy), policy]));
  if (actualByKey.size !== actual.length) return false;
  return expected.every((wanted) => {
    const found = actualByKey.get(key(wanted));
    return Boolean(found) && policyFields.every((field) => {
      const a = wanted[field];
      const b = found[field];
      return Array.isArray(a) && Array.isArray(b)
        ? a.length === b.length && a.every((value, index) => value === b[index])
        : a === b;
    });
  });
}

function policyStatements(sql) {
  return [...sql.matchAll(/CREATE POLICY\b[\s\S]*?;/gi)].map(([statement]) => statement.trim());
}

function policyKey(statement) {
  const match = statement.match(/CREATE POLICY\s+([a-z_]+)\s+ON\s+(public|worksphere_auth|pg_temp)\.([a-z_]+)/i);
  return match ? `${match[3]}.${match[1]}` : null;
}

test("migration 0006 adds only forward task-management tables with forced RLS", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8").catch(() => null);
  assert.ok(sql, "migration 0006 must exist");
  for (const relation of ["projects", "project_milestones", "tasks", "task_comments", "task_activity", "notification_outbox"]) {
    assert.match(sql, new RegExp(`CREATE TABLE public\\.${relation}\\b`));
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${relation} ENABLE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${relation} FORCE ROW LEVEL SECURITY`));
  }
  assert.doesNotMatch(sql, /DROP\s+(TABLE|SCHEMA|ROLE)|ALTER\s+TABLE\s+public\.(organizations|users|organization_memberships|user_sessions)\s/i);
});

test("migration 0006 enforces monotonic versions and prevents indirect subtask cycles", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8").catch(() => "");
  assert.match(sql, /NEW\.version\s*:=\s*OLD\.version\s*\+\s*1/i);
  assert.match(sql, /NEW\.version IS DISTINCT FROM OLD\.version/i);
  assert.match(sql, /version BETWEEN 1 AND 9007199254740991/i);
  assert.match(sql, /WITH\s+RECURSIVE/i);
  assert.match(sql, /pg_advisory_xact_lock/i);
  assert.match(sql, /NEW\.id/i);
  assert.match(sql, /RAISE EXCEPTION 'Subtask parent would create a cycle'\s+USING ERRCODE = '23514', CONSTRAINT = 'tasks_parent_no_cycle'/i);
});

test("migration 0006 keeps activity append-only and outbox privileges separate", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8").catch(() => "");
  assert.match(sql, /GRANT SELECT ON TABLE public\.task_activity TO worksphere_app/i);
  assert.doesNotMatch(sql, /GRANT\s+(?:ALL|INSERT|UPDATE|DELETE)[^;]*task_activity[^;]*worksphere_app/i);
  assert.match(sql, /CREATE POLICY ws_internal_owner_access ON public\.notification_outbox TO worksphere_migrator/i);
  assert.doesNotMatch(sql, /GRANT[^;]*notification_outbox[^;]*worksphere_app/i);
  assert.doesNotMatch(sql, /GRANT[^;]*notification_outbox[^;]*worksphere_worker/i);
  assert.doesNotMatch(sql, /ON ALL SEQUENCES IN SCHEMA public/i);
  assert.doesNotMatch(sql, /to_jsonb\(NEW\)|to_jsonb\(OLD\)/i);
  assert.match(sql, /description.*changed/is);
  assert.match(sql, /CREATE POLICY tasks_assigned_member_update/);
  assert.match(sql, /CREATE FUNCTION public\.validate_task_write\(\)/);
  assert.match(sql, /Members may only update status on tasks assigned to them/);
  assert.match(sql, /CREATE POLICY projects_manager_insert/);
  assert.match(sql, /CREATE POLICY milestones_manager_insert/);
});

test("migration 0006 emits assignment and status notifications independently", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8").catch(() => "");
  const trigger = sql.match(/CREATE FUNCTION public\.record_task_activity\(\)[\s\S]*?\$function\$;/i)?.[0] ?? "";
  assert.match(trigger, /IF NEW\.assignee_user_id IS DISTINCT FROM OLD\.assignee_user_id[\s\S]*?task\.assigned/i);
  assert.match(trigger, /IF NEW\.status IS DISTINCT FROM OLD\.status[\s\S]*?task\.status_changed/i);
  assert.equal((trigger.match(/INSERT INTO public\.notification_outbox/g) ?? []).length, 3,
    "insert, reassignment, and status-change events each have a separately idempotent insert path");
  assert.equal((trigger.match(/ON CONFLICT \(organization_id, idempotency_key\) DO NOTHING/g) ?? []).length, 3);
});

test("migration 0006 is runner-transaction-owned and uses restrictive audit references", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8").catch(() => "");
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(sql, /\n\s*COMMIT\s*;\s*$/i);
  for (const constraint of [
    "projects_created_by_fk", "milestones_created_by_fk", "tasks_created_by_fk",
    "comments_author_fk", "activity_actor_fk", "outbox_recipient_fk", "outbox_created_by_fk"
  ]) {
    assert.match(sql, new RegExp(`CONSTRAINT ${constraint} FOREIGN KEY`, "i"));
  }
  assert.match(sql, /tasks_parent_fk[\s\S]*ON DELETE RESTRICT/i);
});

test("migration 0006 preflights runtime roles, required tables/functions, forced RLS and unexpected policies", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8").catch(() => "");
  assert.match(sql, /worksphere_app.*worksphere_authn.*worksphere_migrator/s);
  assert.match(sql, /pg_catalog\.pg_auth_members/);
  assert.match(sql, /relrowsecurity AND relation\.relforcerowsecurity/);
  assert.match(sql, /exact migration 0004\/0005 RLS policy definitions/i);
  assert.match(sql, /to_regprocedure\('worksphere_auth\.current_actor_id\(\)'\)/);
  assert.match(sql, /to_regclass\('public\.projects'\)/);
});

test("migration 0006 policy preflight compares the full catalog definition against 0004/0005-derived policies", async () => {
  const [sql, migration4, migration5] = await Promise.all([
    readFile(path.join(root, "0006_task_management.sql"), "utf8"),
    readFile(path.join(root, "0004_secure_runtime_access.sql"), "utf8"),
    readFile(path.join(root, "0005_organization_discovery_platform_admin.sql"), "utf8")
  ]);
  const sourcePolicies = [...policyStatements(migration4), ...policyStatements(migration5)]
    .filter((statement) => /\bON\s+(?:public|worksphere_auth)\./i.test(statement));
  const sourceByKey = new Map(sourcePolicies.map((statement) => [policyKey(statement), statement]));
  const oraclePolicies = policyStatements(sql).filter((statement) => /\bON\s+pg_temp\./i.test(statement));
  const oracleByKey = new Map(oraclePolicies.map((statement) => [policyKey(statement), statement]));
  assert.deepEqual([...oracleByKey.keys()].sort(), [...sourceByKey.keys()].sort(),
    "0006 must compile exactly the existing 0004/0005 policy set");
  for (const [key, source] of sourceByKey) {
    const expectedOracle = source.replace(/\bON\s+(?:public|worksphere_auth)\./i, "ON pg_temp.");
    const normalize = (statement) => statement.replace(/\s+/g, " ").trim();
    assert.equal(normalize(oracleByKey.get(key)), normalize(expectedOracle),
      `the ${key} oracle must use the original policy definition from migration 0004/0005`);
  }
  assert.match(sql, /policy\.schemaname\s*=/i);
  assert.match(sql, /policy\.tablename\s*=\s*target\.target_table/i);
  for (const field of ["permissive", "roles", "cmd", "qual", "with_check"]) {
    assert.match(sql, new RegExp(`(?:actual\\.${field}\\s+IS DISTINCT FROM\\s+expected\\.${field}|expected\\.${field}\\s+IS DISTINCT FROM\\s+actual\\.${field})`, "i"),
      `policy preflight must compare ${field}`);
  }
  assert.match(sql, /FULL\s+OUTER\s+JOIN/i, "missing and unexpected policies must both be detected");
  assert.match(sql, /pg_catalog\.pg_my_temp_schema\(\)/i, "expected policy definitions must be isolated in the current transaction's temporary schema");
  assert.match(sql, /ON COMMIT DROP/i, "the temporary policy comparison tables must not persist after the runner commit");
});

test("policy comparison accepts the exact expected catalog definition", () => {
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, roles: [...baselinePolicy.roles] }]), true);
});

test("policy comparison rejects a same-name broadened USING expression", () => {
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, qual: "true" }]), false);
});

test("policy comparison rejects an unexpected policy", () => {
  assert.equal(policySetMatches([baselinePolicy], [baselinePolicy, { ...baselinePolicy, name: "extra_policy" }]), false);
});

test("policy comparison rejects a missing policy", () => {
  assert.equal(policySetMatches([baselinePolicy], []), false);
});

test("policy comparison rejects wrong command and role", () => {
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, cmd: "UPDATE" }]), false);
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, roles: ["PUBLIC"] }]), false);
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, permissive: "RESTRICTIVE" }]), false);
});

test("policy comparison rejects a policy attached to the wrong schema or table", () => {
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, schema: "worksphere_auth" }]), false);
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, table: "user_sessions" }]), false);
});

test("policy comparison rejects wrong USING and WITH CHECK expressions", () => {
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, qual: "id IS NOT NULL" }]), false);
  assert.equal(policySetMatches([baselinePolicy], [{ ...baselinePolicy, with_check: "true" }]), false);
});

test("policy comparison rejects a newly permissive extra policy", () => {
  assert.equal(policySetMatches([baselinePolicy], [baselinePolicy, {
    ...baselinePolicy, name: "organizations_allow_all", roles: ["worksphere_app"], qual: "true"
  }]), false);
});

test("membership deletion is restricted until assigned tasks are explicitly unassigned", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8");
  assert.match(sql, /tasks_assignee_membership_fk[\s\S]*REFERENCES public\.organization_memberships\(organization_id, user_id\) ON DELETE RESTRICT/i);
  assert.doesNotMatch(sql, /tasks_assignee_membership_fk[\s\S]*ON DELETE SET NULL/i);
  assert.match(sql, /NEW\.assignee_user_id IS DISTINCT FROM OLD\.assignee_user_id[\s\S]*changed_fields[\s\S]*assigneeUserId/i);
});

test("migration 0006 blocks lifecycle operations that direct application SQL could bypass", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8");
  assert.match(sql, /CREATE FUNCTION public\.validate_milestone_project_lifecycle\(\)/i);
  assert.match(sql, /CREATE TRIGGER milestones_validate_project_lifecycle[\s\S]*?BEFORE INSERT ON public\.project_milestones/i);
  assert.match(sql, /CREATE FUNCTION public\.validate_task_comment_lifecycle\(\)/i);
  assert.match(sql, /CREATE TRIGGER comments_validate_active_task[\s\S]*?BEFORE INSERT ON public\.task_comments/i);
  assert.match(sql, /NEW\.project_id[\s\S]*project_archived_at IS NOT NULL[\s\S]*milestones_active_project/i);
  assert.match(sql, /NEW\.task_id[\s\S]*task_archived_at IS NOT NULL[\s\S]*comments_active_task/i);
  assert.match(sql, /NEW\.archived_at IS DISTINCT FROM OLD\.archived_at/,
    "restore operations must remain an explicit single-row update rather than cascading to children");
});

test("task write trigger locks and validates active project and milestone parents on INSERT and UPDATE", async () => {
  const sql = await readFile(path.join(root, "0006_task_management.sql"), "utf8");
  const start = sql.indexOf("CREATE FUNCTION public.validate_task_write()");
  const end = sql.indexOf("$function$;", start);
  const trigger = sql.slice(start, end);
  const insertAndUpdateAuthorization = trigger.indexOf("IF TG_OP = 'INSERT' THEN");
  const sharedProjectLock = trigger.indexOf("FROM public.projects AS project", insertAndUpdateAuthorization);
  const sharedMilestoneLock = trigger.indexOf("FROM public.project_milestones AS milestone", sharedProjectLock);
  const parentCheck = trigger.indexOf("Tasks require an active project", sharedProjectLock);
  const milestoneCheck = trigger.indexOf("Tasks require an active milestone in the same project", sharedMilestoneLock);
  assert.ok(start >= 0 && end > start);
  assert.ok(sharedProjectLock > insertAndUpdateAuthorization,
    "parent checks must run after both the INSERT and UPDATE authorization branches");
  assert.ok(sharedProjectLock < sharedMilestoneLock && sharedMilestoneLock < trigger.indexOf("IF parent_changed"),
    "project then milestone locks must be acquired before cycle checks and task commit");
  assert.ok(parentCheck > sharedProjectLock && milestoneCheck > sharedMilestoneLock);
  assert.match(trigger.slice(sharedProjectLock, sharedMilestoneLock), /FOR SHARE/i);
  assert.match(trigger.slice(sharedMilestoneLock, trigger.indexOf("IF parent_changed")), /FOR SHARE/i);
  assert.match(trigger, /CONSTRAINT = 'tasks_active_project'/i);
  assert.match(trigger, /CONSTRAINT = 'tasks_active_milestone'/i);
  assert.match(trigger, /ARRAY\[OLD\.milestone_id, NEW\.milestone_id\]/i,
    "UPDATE must validate the current and requested milestone, including detach attempts");
  assert.match(trigger, /ORDER BY candidate\.id/i,
    "multiple milestone locks must use deterministic ordering");
});
