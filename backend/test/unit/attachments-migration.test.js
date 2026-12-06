import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const migrationPath = path.join(root, "database/migrations/0015_attachments.sql");

async function loadMigration() {
  return readFile(migrationPath, "utf8");
}

function tableBlock(sql, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return sql.match(new RegExp(`CREATE TABLE public\\.${escaped}\\s*\\(([\\s\\S]*?)\\n\\);`, "i"))?.[1] ?? "";
}

function functionBlock(sql, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return sql.match(new RegExp(`CREATE FUNCTION ${escaped}\\([\\s\\S]*?\\$function\\$([\\s\\S]*?)\\$function\\$;`, "i"))?.[0] ?? "";
}

function statements(sql, expression) {
  return [...sql.matchAll(expression)].map((match) => match[0]);
}

test("migration 0015 defines constrained attachment metadata and append-only events", async () => {
  const sql = await loadMigration();
  const attachments = tableBlock(sql, "attachments");
  const events = tableBlock(sql, "attachment_events");

  assert.ok(attachments, "public.attachments must be created");
  assert.ok(events, "public.attachment_events must be created");
  for (const column of [
    "id uuid PRIMARY KEY", "organization_id uuid NOT NULL", "project_id uuid NOT NULL",
    "task_id uuid", "uploaded_by_user_id uuid NOT NULL", "storage_key varchar\\(64\\) NOT NULL",
    "display_filename", "media_type", "byte_size", "sha256", "lifecycle_state",
    "idempotency_key", "pending_expires_at", "cleanup_attempt_count", "cleanup_available_at",
    "cleanup_claim_token", "cleanup_claimed_until", "cleanup_last_error_code", "storage_deleted_at"
  ]) assert.match(attachments, new RegExp(column, "i"), `attachments must include ${column}`);
  assert.match(attachments, /byte_size\s+BETWEEN\s+1\s+AND\s+26214400/i, "file bytes must be bounded at 25 MiB");
  assert.match(sql, /1073741824/, "organization quota must be represented as 1 GiB");
  assert.match(attachments, /INTERVAL\s+'24 hours'/i, "pending uploads must expire after 24 hours");
  assert.match(sql, /INTERVAL\s+'6 hours'/i, "cleanup retries must be separated by six hours");
  assert.match(attachments, /REFERENCES public\.projects\s*\(id, organization_id\)\s+ON DELETE RESTRICT/i);
  assert.match(attachments, /REFERENCES public\.tasks\s*\(id, organization_id, project_id\)\s+ON DELETE RESTRICT/i);
  assert.match(attachments, /REFERENCES public\.organizations\s*\(id\)\s+ON DELETE RESTRICT/i);
  assert.match(attachments, /REFERENCES public\.users\s*\(id\)\s+ON DELETE RESTRICT/i);
  assert.match(sql, /UNIQUE\s*\(organization_id, uploaded_by_user_id, idempotency_key\)/i);

  for (const column of ["attachment_id", "organization_id", "project_id", "event_type", "actor_user_id", "actor_kind", "event_data", "created_at"]) {
    assert.match(events, new RegExp(`\\b${column}\\b`, "i"), `attachment_events must include ${column}`);
  }
  assert.match(events, /REFERENCES public\.attachments\s*\(id, organization_id, project_id\)\s+ON DELETE RESTRICT/i);
  assert.match(events, /REFERENCES public\.users\s*\(id\)\s+ON DELETE RESTRICT/i);
  assert.match(events, /CHECK\s*\(.*actor_kind/is);
});

test("both attachment tables use forced tenant RLS and resource-scoped read policies", async () => {
  const sql = await loadMigration();
  for (const relation of ["attachments", "attachment_events"]) {
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${relation} ENABLE ROW LEVEL SECURITY`, "i"));
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${relation} FORCE ROW LEVEL SECURITY`, "i"));
    assert.match(sql, new RegExp(`CREATE POLICY ws_internal_owner_access ON public\\.${relation} TO worksphere_migrator`, "i"));
    assert.match(sql, new RegExp(`CREATE POLICY ${relation}_member_read[\\s\\S]*?current_setting\\('app\\.current_organization_id'[\\s\\S]*?is_current_member`, "i"));
  }
  assert.match(sql, /project_id[\s\S]*?organization_id[\s\S]*?is_current_member/i);
  assert.match(sql, /task_id[\s\S]*?project_id[\s\S]*?organization_id/i);
  assert.match(sql, /current_actor_id\(\)/i);
});

test("application writes are limited to actor-derived transition functions", async () => {
  const sql = await loadMigration();
  assert.doesNotMatch(sql, /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)[\s\S]*?ON\s+TABLE\s+public\.(?:attachments|attachment_events)[\s\S]*?TO\s+worksphere_app/i);
  assert.match(sql, /REVOKE ALL(?: PRIVILEGES)? ON TABLE public\.attachments, public\.attachment_events\s+FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker/i);
  const appFunctionRevokes = sql.match(/REVOKE ALL ON FUNCTION worksphere_auth\.attachment_actor_allowed[\s\S]*?FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker;/i)?.[0] ?? "";
  const appFunctionGrants = sql.match(/GRANT EXECUTE ON FUNCTION worksphere_auth\.reserve_attachment_upload[\s\S]*?TO worksphere_app;/i)?.[0] ?? "";
  for (const functionName of [
    "reserve_attachment_upload", "mark_attachment_available", "mark_attachment_failed", "soft_delete_attachment"
  ]) {
    const body = functionBlock(sql, `worksphere_auth.${functionName}`);
    assert.ok(body, `${functionName} must be defined`);
    assert.match(body, /SECURITY DEFINER/i);
    assert.match(body, /current_actor_id\(\)/i, `${functionName} must derive its actor from the session helper`);
    assert.match(sql, new RegExp(`ALTER FUNCTION worksphere_auth\\.${functionName}\\([\\s\\S]*?OWNER TO worksphere_migrator`, "i"));
    assert.match(body, /row_security\s*=\s*on/i);
    assert.match(body, /search_path\s*=\s*pg_catalog/i);
    assert.match(appFunctionRevokes, new RegExp(`worksphere_auth\\.${functionName}\\(`, "i"));
    assert.match(appFunctionGrants, new RegExp(`worksphere_auth\\.${functionName}\\(`, "i"));
  }
  assert.match(sql, /task_assignee\s*=\s*requested_actor_id/i);
  assert.match(sql, /owner.*admin.*manager/is);
  assert.match(sql, /lifecycle_state\s*=\s*'pending'/i);
  assert.match(sql, /lifecycle_state\s*=\s*'available'/i);
  assert.match(sql, /lifecycle_state\s*=\s*'deleted'/i);
});

test("attachment events are append-only and cleanup is exposed only through worker functions", async () => {
  const sql = await loadMigration();
  assert.match(sql, /CREATE TRIGGER attachment_events_append_only\s+BEFORE UPDATE OR DELETE ON public\.attachment_events/i);
  assert.match(sql, /RAISE EXCEPTION[^;]*(?:append.only|immutable)/i);
  assert.doesNotMatch(sql, /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)[\s\S]*?attachment_events[\s\S]*?TO\s+worksphere_app/i);
  const workerFunctionRevokes = sql.match(/REVOKE ALL ON FUNCTION worksphere_auth\.attachment_actor_allowed[\s\S]*?FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker;/i)?.[0] ?? "";
  const workerFunctionGrants = sql.match(/GRANT EXECUTE ON FUNCTION public\.claim_attachment_cleanup[\s\S]*?TO worksphere_worker;/i)?.[0] ?? "";

  for (const functionName of ["claim_attachment_cleanup", "complete_attachment_cleanup", "retry_attachment_cleanup"]) {
    const body = functionBlock(sql, `public.${functionName}`);
    assert.ok(body, `${functionName} must be defined`);
    assert.match(body, /SECURITY DEFINER/i);
    assert.match(body, /session_user\s*<>\s*'worksphere_worker'/i);
    assert.match(body, /row_security\s*=\s*on/i);
    assert.match(body, /search_path\s*=\s*pg_catalog/i);
    assert.match(sql, new RegExp(`ALTER FUNCTION public\\.${functionName}\\([\\s\\S]*?OWNER TO worksphere_migrator`, "i"));
    assert.match(workerFunctionRevokes, new RegExp(`public\\.${functionName}\\(`, "i"));
    assert.match(workerFunctionGrants, new RegExp(`public\\.${functionName}\\(`, "i"));
  }
  assert.doesNotMatch(sql, /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)[\s\S]*?ON\s+TABLE\s+public\.(?:attachments|attachment_events)[\s\S]*?TO\s+worksphere_worker/i);
  assert.doesNotMatch(sql, /GRANT EXECUTE ON FUNCTION public\.(?:claim|complete|retry)_attachment_cleanup[^;]*TO worksphere_app/i);
  assert.doesNotMatch(sql, /RETURNS[^;]*physical_path|physical_path\s+text/i);
});

test("migration preflights required roles, parent keys, forced RLS, helpers, grants, and conflicting policies", async () => {
  const sql = await loadMigration();
  assert.match(sql, /current_user\s*<>\s*'worksphere_migrator'/i);
  assert.match(sql, /worksphere_app/);
  assert.match(sql, /worksphere_authn/);
  assert.match(sql, /worksphere_worker/);
  assert.match(sql, /pg_auth_members/i);
  assert.match(sql, /relrowsecurity[\s\S]*relforcerowsecurity[\s\S]*relowner/i);
  assert.match(sql, /UNIQUE \(id, organization_id\)/i);
  assert.match(sql, /UNIQUE \(id, organization_id, project_id\)/i);
  assert.match(sql, /current_actor_id\(\)/i);
  assert.match(sql, /is_current_member\(uuid\)/i);
  assert.match(sql, /has_function_privilege\('worksphere_app'/i);
  assert.match(sql, /has_table_privilege\('worksphere_app', 'public\.projects', 'SELECT'\)/i);
  assert.match(sql, /has_table_privilege\('worksphere_app', 'public\.tasks', 'SELECT'\)/i);
  assert.match(sql, /unexpected[\s\S]*polic/i);
  assert.match(sql, /to_regclass\('public\.attachments'\)/i);
  assert.match(sql, /to_regclass\('public\.attachment_events'\)/i);
  assert.match(sql, /to_regprocedure\('public\.prevent_attachment_event_mutation\(\)'\)/i);
  assert.match(sql, /has_table_privilege[\s\S]*attachments/i);
});

test("migration is forward-only, runner-transaction-owned, private, and limited to attachment objects", async () => {
  const sql = await loadMigration();
  const executable = sql.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(executable, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(executable, /\n\s*COMMIT\s*;\s*$/i);
  assert.doesNotMatch(executable, /\bDROP\s+(?:TABLE|SCHEMA|ROLE|FUNCTION|POLICY|TYPE)\b/i);
  assert.doesNotMatch(executable, /CREATE\s+PUBLICATION|CREATE\s+POLICY\s+[^;]*\bTO\s+PUBLIC\b/i);
  assert.doesNotMatch(executable, /(?:publicly_accessible|public-read|anonymous)/i);

  const createdTables = statements(executable, /CREATE TABLE public\.\w+/gi).join(" ").match(/public\.\w+/g) ?? [];
  assert.deepEqual(createdTables.sort(), ["public.attachment_events", "public.attachments"].sort());
  const alteredTables = statements(executable, /ALTER TABLE public\.\w+\s+(?:ENABLE|FORCE|DISABLE|NO FORCE|OWNER)/gi).join(" ").match(/public\.\w+/g) ?? [];
  assert.ok(alteredTables.length > 0 && alteredTables.every((name) => ["public.attachments", "public.attachment_events"].includes(name)));
  assert.doesNotMatch(executable, /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.(?!claim_attachment_cleanup|complete_attachment_cleanup|retry_attachment_cleanup|prevent_attachment_event_mutation)/i);
  assert.doesNotMatch(executable, /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+worksphere_auth\.(?!attachment_actor_allowed|reserve_attachment_upload|mark_attachment_available|mark_attachment_failed|soft_delete_attachment|get_attachment_storage_key)/i);
});

test("migration 0015 never passes DELETE to has_any_column_privilege and checks attachment_events DELETE at table level", async () => {
  const sql = await loadMigration();
  assert.doesNotMatch(sql, /has_any_column_privilege\([^)]*'DELETE'\)/i);
  assert.match(sql, /has_table_privilege\('worksphere_app',\s*'public\.attachment_events',\s*'DELETE'\)/i);
});
