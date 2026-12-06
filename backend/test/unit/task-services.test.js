import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createProject, updateProject, updateMilestone
} from "../../src/projects/service.js";
import { TaskForbiddenError, TaskNotFoundError, TaskVersionConflictError } from "../../src/tasks/authorization.js";
import { updateTask } from "../../src/tasks/service.js";
import { InputValidationError } from "../../src/tasks/validation.js";

const orgId = "4c59cc31-cdd8-46cf-9280-709885cda310";
const projectId = "85c80683-b2dd-4bf6-9ce2-bd9e68ae90c3";
const taskId = "84dbe291-eaec-42f2-8ca7-1a4e82559132";
const actorId = "0ef1334e-3afc-446a-bdfb-547631d8d21a";
const otherUserId = "660ef449-47b7-46f4-bb0e-c8b110ae62e6";
const sessionTokenHash = "a".repeat(64);

function fakePool({
  role = "manager", member = true, taskVersion = 3, assignee = actorId,
  taskMilestoneId = null, taskArchived = false, projectArchived = false, milestoneArchived = false, lockedTaskVersion
} = {}) {
  const calls = [];
  const releases = [];
  const task = {
    id: taskId, organization_id: orgId, project_id: projectId, milestone_id: taskMilestoneId,
    parent_task_id: null, title: "Initial", description: null, status: "todo", priority: "normal",
    assignee_user_id: assignee, due_date: null, version: taskVersion, created_by: actorId,
    created_at: new Date("2026-11-30T00:00:00Z"), updated_at: new Date("2026-11-30T00:00:00Z"),
    archived_at: taskArchived ? new Date("2026-11-30T00:00:00Z") : null
  };
  const client = {
    async query(sql, params = []) {
      const normalized = String(sql).trim();
      calls.push({ sql: normalized, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [], rowCount: 0 };
      if (normalized.includes("current_session_token_hash") || normalized.includes("current_organization_id")) return { rows: [{ set_config: "ok" }] };
      if (normalized.includes("is_current_member")) return { rows: [{ is_member: member }], rowCount: 1 };
      if (normalized.includes("membership.role::text")) {
        return { rows: member ? [{ role, actor_id: actorId }] : [], rowCount: member ? 1 : 0 };
      }
      if (normalized.startsWith("SELECT id FROM public.projects")) {
        return { rows: projectArchived ? [] : [{ id: projectId }], rowCount: projectArchived ? 0 : 1 };
      }
      if (normalized.startsWith("SELECT id FROM public.project_milestones") ||
          normalized.startsWith("SELECT 1 FROM public.project_milestones")) {
        return { rows: milestoneArchived ? [] : [{ id: taskMilestoneId ?? milestoneId }], rowCount: milestoneArchived ? 0 : 1 };
      }
      if (normalized.includes("SELECT id, organization_id, project_id") && normalized.includes("FROM public.tasks")) {
        const selectedTask = normalized.includes("FOR UPDATE") && lockedTaskVersion !== undefined
          ? { ...task, version: lockedTaskVersion }
          : task;
        return { rows: [selectedTask], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT 1 FROM public.organization_memberships")) {
        return { rows: [{ "?column?": 1 }], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE public.tasks SET")) {
        const updated = { ...task, version: task.version + 1, updated_at: new Date("2026-12-01T00:00:00Z") };
        const assignedIndex = normalized.indexOf("assignee_user_id =");
        if (assignedIndex >= 0) {
          const paramNumber = Number(normalized.slice(assignedIndex).match(/\$(\d+)/)?.[1]);
          updated.assignee_user_id = params[paramNumber - 1];
        }
        return { rows: [updated], rowCount: 1 };
      }
      if (normalized.startsWith("INSERT INTO public.notification_outbox")) return { rows: [], rowCount: 1 };
      if (normalized.startsWith("INSERT INTO public.projects")) {
        return { rows: [{
          id: projectId, organization_id: orgId, name: params[1], description: params[2], status: "active",
          created_by: params[3], created_at: new Date("2026-12-01T00:00:00Z"),
          updated_at: new Date("2026-12-01T00:00:00Z"), archived_at: null
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release(error) { releases.push(error ?? null); }
  };
  return { calls, releases, pool: { async connect() { return client; } } };
}

const auth = { userId: otherUserId, sessionTokenHash };

test("project creation obtains the actor from database session context, not auth or body IDs", async () => {
  const fake = fakePool({ role: "manager" });
  const project = await createProject(fake.pool, auth, orgId, {
    name: "Roadmap", description: null
  });
  assert.equal(project.createdBy, actorId);
  const insert = fake.calls.find(({ sql }) => sql.startsWith("INSERT INTO public.projects"));
  assert.deepEqual(insert.params, [orgId, "Roadmap", null, actorId]);
  assert.equal(fake.calls.some(({ params }) => params.includes(otherUserId)), false);
  assert.deepEqual(fake.calls.slice(0, 2).map(({ sql }) => sql), ["BEGIN", expectSessionContext(fake.calls)]);
  assert.equal(fake.releases.length, 1);
  assert.equal(fake.releases[0], null);
});

test("members cannot create projects even when they are authenticated", async () => {
  const fake = fakePool({ role: "member" });
  await assert.rejects(createProject(fake.pool, auth, orgId, { name: "Forbidden" }), TaskForbiddenError);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("INSERT INTO public.projects")), false);
  assert.equal(fake.calls.at(-1).sql, "ROLLBACK");
});

test("only owner, admin, and manager can create projects", async () => {
  for (const role of ["owner", "admin", "manager"]) {
    const fake = fakePool({ role });
    const result = await createProject(fake.pool, auth, orgId, { name: `Allowed for ${role}` });
    assert.equal(result.name, `Allowed for ${role}`);
  }
  const unknownRole = fakePool({ role: "platform_admin" });
  await assert.rejects(createProject(unknownRole.pool, auth, orgId, { name: "No org membership role" }), TaskNotFoundError);
  assert.equal(unknownRole.calls.some(({ sql }) => sql.startsWith("INSERT INTO public.projects")), false);
});

const milestoneId = "01fb5ae8-f340-40f2-90f5-3f5967487456";

function archiveUpdatePool({ projectArchived = false } = {}) {
  const calls = [];
  const project = {
    id: projectId, organization_id: orgId, name: "Roadmap", description: null,
    status: projectArchived ? "archived" : "active", created_by: actorId, created_at: new Date("2026-12-01T00:00:00Z"),
    updated_at: new Date("2026-12-01T00:00:00Z"), archived_at: projectArchived ? new Date("2026-12-02T00:00:00Z") : null
  };
  const milestone = {
    id: milestoneId, organization_id: orgId, project_id: projectId, name: "Launch",
    description: null, due_date: null, position: 0, status: "active", created_by: actorId,
    created_at: new Date("2026-12-01T00:00:00Z"), updated_at: new Date("2026-12-01T00:00:00Z"),
    archived_at: null
  };
  const client = {
    async query(sql, params = []) {
      const normalized = String(sql).trim();
      calls.push({ sql: normalized, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [], rowCount: 0 };
      if (normalized.includes("app.current_session_token_hash") || normalized.includes("app.current_organization_id")) {
        return { rows: [{ set_config: "ok" }], rowCount: 1 };
      }
      if (normalized.includes("is_current_member")) return { rows: [{ is_member: true }], rowCount: 1 };
      if (normalized.includes("membership.role::text")) return { rows: [{ role: "manager", actor_id: actorId }], rowCount: 1 };
      if (normalized.startsWith("SELECT id, organization_id, name, description, status") &&
          normalized.includes("FROM public.projects")) return { rows: [project], rowCount: 1 };
      if (normalized.startsWith("UPDATE public.projects SET")) {
        const archived = params[2];
        return { rows: [{
          ...project,
          name: normalized.includes("name = $3") ? params[2] : project.name,
          status: typeof archived === "boolean" ? (archived ? "archived" : "active") : project.status,
          archived_at: typeof archived === "boolean" ? (archived ? new Date("2026-12-02T00:00:00Z") : null) : project.archived_at
        }], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE public.project_milestones SET")) {
        const archived = params[3];
        return { rows: [{
          ...milestone,
          status: typeof archived === "boolean" ? (archived ? "archived" : "active") : milestone.status,
          archived_at: typeof archived === "boolean" ? (archived ? new Date("2026-12-02T00:00:00Z") : null) : milestone.archived_at
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return { calls, pool: { async connect() { return client; } } };
}

function assertArchiveStateUpdate(fake, table, archiveParameter) {
  const update = fake.calls.find(({ sql }) => sql.startsWith(`UPDATE public.${table} SET`));
  assert.ok(update);
  assert.match(update.sql, /status = CASE WHEN \$\d+ THEN 'archived' ELSE 'active' END/);
  assert.match(update.sql, /archived_at = CASE WHEN \$\d+ THEN pg_catalog\.statement_timestamp\(\) ELSE NULL END/);
  const statusParam = Number(update.sql.match(/status = CASE WHEN \$(\d+)/)[1]);
  const timestampParam = Number(update.sql.match(/archived_at = CASE WHEN \$(\d+)/)[1]);
  assert.equal(statusParam, timestampParam, "both CHECK-constrained columns use the same bound archive value");
  assert.equal(update.params[statusParam - 1], archiveParameter);
  assert.equal(update.params.some((value) => value === "archived" || value === "active"), false,
    "status literals remain fixed SQL constants rather than user-provided values");
}

test("archive handling precedes ordinary column mapping", async () => {
  const source = await readFile(new URL("../../src/projects/service.js", import.meta.url), "utf8");
  const start = source.indexOf("function updateSet(");
  const end = source.indexOf("\nexport async function listProjects", start);
  const helper = source.slice(start, end);
  assert.ok(start >= 0 && end > start, "the project patch builder must remain locally auditable");
  assert.ok(helper.indexOf('field === "archived"') < helper.indexOf("mapping[field]"),
    "archived is a paired status/timestamp operation, not a physical column mapping");
  assert.doesNotMatch(source, /archived\s*:\s*"archived"/,
    "archive must not rely on a sentinel mapping entry");
});

test("project archive sets the archived status and timestamp together", async () => {
  const fake = archiveUpdatePool();
  await updateProject(fake.pool, auth, orgId, projectId, { archived: true });
  assertArchiveStateUpdate(fake, "projects", true);
});

test("project restore clears the archive timestamp and restores active status", async () => {
  const fake = archiveUpdatePool();
  await updateProject(fake.pool, auth, orgId, projectId, { archived: false });
  assertArchiveStateUpdate(fake, "projects", false);
});

test("milestone archive sets the archived status and timestamp together", async () => {
  const fake = archiveUpdatePool();
  await updateMilestone(fake.pool, auth, orgId, projectId, milestoneId, { archived: true });
  assertArchiveStateUpdate(fake, "project_milestones", true);
});

test("milestone restore clears the archive timestamp and restores active status", async () => {
  const fake = archiveUpdatePool();
  await updateMilestone(fake.pool, auth, orgId, projectId, milestoneId, { archived: false });
  assertArchiveStateUpdate(fake, "project_milestones", false);
});

test("milestone updates are rejected when parent project is archived", async () => {
  const fake = archiveUpdatePool({ projectArchived: true });
  await assert.rejects(
    updateMilestone(fake.pool, auth, orgId, projectId, milestoneId, { name: "Blocked edit" }),
    InputValidationError
  );
  await assert.rejects(
    updateMilestone(fake.pool, auth, orgId, projectId, milestoneId, { archived: false }),
    InputValidationError
  );
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("UPDATE public.project_milestones")), false);
});

test("ordinary project fields remain parameterized and unmapped input is rejected", async () => {
  const fake = archiveUpdatePool();
  await updateProject(fake.pool, auth, orgId, projectId, { name: "Updated roadmap" });
  const update = fake.calls.find(({ sql }) => sql.startsWith("UPDATE public.projects SET"));
  assert.match(update.sql, /name = \$3/);
  assert.deepEqual(update.params, [orgId, projectId, "Updated roadmap"]);

  const invalid = archiveUpdatePool();
  await assert.rejects(updateProject(invalid.pool, auth, orgId, projectId, {
    unexpected_column: "unsafe"
  }), InputValidationError);
  assert.equal(invalid.calls.some(({ sql }) => sql.startsWith("UPDATE public.projects SET")), false);
});

test("stale task versions return a conflict and perform no update or outbox write", async () => {
  const fake = fakePool({ taskVersion: 5 });
  await assert.rejects(updateTask(fake.pool, auth, orgId, taskId, {
    expectedVersion: 4, status: "in_progress"
  }), (error) => error instanceof TaskVersionConflictError && error.currentVersion === 5);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("UPDATE public.tasks")), false);
  assert.equal(fake.calls.some(({ sql }) => sql.startsWith("INSERT INTO public.notification_outbox")), false);
  assert.equal(fake.calls.at(-1).sql, "ROLLBACK");
});

test("unassigned members are rejected before a task row lock is requested", async () => {
  const unassignedMember = fakePool({ role: "member", assignee: otherUserId });
  await assert.rejects(updateTask(unassignedMember.pool, auth, orgId, taskId, {
    expectedVersion: 3, status: "done"
  }), TaskForbiddenError);
  const taskReads = unassignedMember.calls.filter(({ sql }) =>
    sql.includes("FROM public.tasks") && sql.startsWith("SELECT"));
  assert.equal(taskReads.length, 1);
  assert.equal(taskReads[0].sql.includes("FOR UPDATE"), false,
    "authorization from the member-visible SELECT must happen before requesting an UPDATE-policy row lock");
});

test("authorized updates lock and re-read the task before checking its version", async () => {
  const staleAfterLock = fakePool({ role: "manager", taskVersion: 3, lockedTaskVersion: 5 });
  await assert.rejects(updateTask(staleAfterLock.pool, auth, orgId, taskId, {
    expectedVersion: 4, status: "in_progress"
  }), (error) => error instanceof TaskVersionConflictError && error.currentVersion === 5);
  const taskReads = staleAfterLock.calls.filter(({ sql }) =>
    sql.startsWith("SELECT") && sql.includes("FROM public.tasks"));
  assert.equal(taskReads.length, 2);
  assert.equal(taskReads[0].sql.includes("FOR UPDATE"), false);
  assert.equal(taskReads[1].sql.includes("FOR UPDATE"), true);
  assert.equal(staleAfterLock.calls.some(({ sql }) => sql.startsWith("UPDATE public.tasks")), false);
});

test("assigned members may change status only; managers may change task fields", async () => {
  const member = fakePool({ role: "member", assignee: actorId });
  const updated = await updateTask(member.pool, auth, orgId, taskId, {
    expectedVersion: 3, status: "in_progress"
  });
  assert.equal(updated.version, 4);
  assert.equal(member.calls.some(({ sql }) => sql.startsWith("UPDATE public.tasks")), true);

  const titleEdit = fakePool({ role: "member", assignee: actorId });
  await assert.rejects(updateTask(titleEdit.pool, auth, orgId, taskId, {
    expectedVersion: 3, title: "forbidden"
  }), TaskForbiddenError);
  assert.equal(titleEdit.calls.some(({ sql }) => sql.startsWith("UPDATE public.tasks")), false);

  const unassignedMember = fakePool({ role: "member", assignee: otherUserId });
  await assert.rejects(updateTask(unassignedMember.pool, auth, orgId, taskId, {
    expectedVersion: 3, status: "done"
  }), TaskForbiddenError);
});

test("task edits and archival require active project and milestone parents", async () => {
  for (const fields of [
    { expectedVersion: 3, title: "edit" },
    { expectedVersion: 3, archived: true }
  ]) {
    const fake = fakePool({ projectArchived: true });
    await assert.rejects(updateTask(fake.pool, auth, orgId, taskId, fields), InputValidationError);
    assert.equal(fake.calls.some(({ sql }) => sql.startsWith("UPDATE public.tasks SET")), false);
  }

  for (const fields of [
    { expectedVersion: 3, status: "in_progress" },
    { expectedVersion: 3, archived: true },
    { expectedVersion: 3, milestoneId: null }
  ]) {
    const fake = fakePool({ taskMilestoneId: milestoneId, milestoneArchived: true });
    await assert.rejects(updateTask(fake.pool, auth, orgId, taskId, fields), InputValidationError);
    assert.equal(fake.calls.some(({ sql }) => sql.startsWith("UPDATE public.tasks SET")), false);
  }
});

test("task restoration rejects archived project or milestone parents before update", async () => {
  for (const parentState of [
    { projectArchived: true },
    { taskMilestoneId: milestoneId, milestoneArchived: true }
  ]) {
    const fake = fakePool({ taskArchived: true, ...parentState });
    await assert.rejects(updateTask(fake.pool, auth, orgId, taskId, {
      expectedVersion: 3, archived: false
    }), InputValidationError);
    assert.equal(fake.calls.some(({ sql }) => sql.startsWith("UPDATE public.tasks SET")), false);
    const projectCheck = fake.calls.findIndex(({ sql }) => sql.startsWith("SELECT id FROM public.projects"));
    const milestoneCheck = fake.calls.findIndex(({ sql }) => sql.startsWith("SELECT id FROM public.project_milestones"));
    assert.ok(projectCheck >= 0 && fake.calls[projectCheck].sql.includes("archived_at IS NULL"));
    assert.equal(fake.calls[projectCheck].sql.includes("FOR SHARE"), false);
    if (parentState.taskMilestoneId) {
      assert.ok(milestoneCheck > projectCheck && fake.calls[milestoneCheck].sql.includes("archived_at IS NULL"));
      assert.equal(fake.calls[milestoneCheck].sql.includes("FOR SHARE"), false);
    }
  }
});

test("task service changes run in one transaction and leave event creation to database triggers", async () => {
  const fake = fakePool({ role: "manager", assignee: null, taskMilestoneId: milestoneId });
  await updateTask(fake.pool, auth, orgId, taskId, {
    expectedVersion: 3, assigneeUserId: otherUserId
  });
  const updateAt = fake.calls.findIndex(({ sql }) => sql.startsWith("UPDATE public.tasks"));
  const projectLockAt = fake.calls.findIndex(({ sql }) => sql.startsWith("SELECT id FROM public.projects"));
  const milestoneLockAt = fake.calls.findIndex(({ sql }) => sql.startsWith("SELECT id FROM public.project_milestones"));
  const outboxAt = fake.calls.findIndex(({ sql }) => sql.startsWith("INSERT INTO public.notification_outbox"));
  const commitAt = fake.calls.findIndex(({ sql }) => sql === "COMMIT");
  assert.ok(projectLockAt > 0 && milestoneLockAt > projectLockAt && updateAt > milestoneLockAt && commitAt > updateAt,
    "service locks the active project and milestone in order before the versioned task update");
  assert.equal(outboxAt, -1, "the API role does not insert outbox records directly");
  assert.equal(fake.calls[updateAt].sql.includes("version = version + 1"), false,
    "the database trigger, not application SQL, advances the version");
});

function expectSessionContext(calls) {
  return calls.find(({ sql }) => sql.includes("app.current_session_token_hash"))?.sql;
}
