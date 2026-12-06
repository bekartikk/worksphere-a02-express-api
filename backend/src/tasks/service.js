import { TenantAccessError, withTenantContext } from "../db/tenant-context.js";
import {
  TaskForbiddenError, TaskManagementError, TaskManagementUnavailableError,
  TaskNotFoundError, TaskVersionConflictError, canUpdateTask, loadCurrentMembership,
  requireProjectManager
} from "./authorization.js";
import {
  InputValidationError, makeTimestampCursor, parseCommentInput, parseListLimitQuery,
  parseListPage, parseOrganizationId, parseTaskCreateInput, parseTaskPatch
} from "./validation.js";
import {
  findActiveMilestoneId, findProjectId, findTaskById, hasActiveMilestoneInProject,
  hasActiveTaskInProject, hasOrganizationMembership, insertTask, insertTaskComment,
  selectTaskActivity, selectTaskComments, selectTasks, updateTaskByIdAndVersion
} from "./repository.js";

function toTask(row) {
  return {
    id: row.id, organizationId: row.organization_id, projectId: row.project_id,
    milestoneId: row.milestone_id, parentTaskId: row.parent_task_id,
    title: row.title, description: row.description, status: row.status,
    priority: row.priority, assigneeUserId: row.assignee_user_id,
    dueDate: row.due_date, version: Number(row.version), createdBy: row.created_by,
    createdAt: row.created_at, updatedAt: row.updated_at, archivedAt: row.archived_at
  };
}

async function inTenant(pool, auth, organizationId, callback) {
  try {
    return await withTenantContext(pool, {
      sessionTokenHash: auth?.sessionTokenHash,
      organizationId: parseOrganizationId(organizationId)
    }, callback);
  } catch (error) {
    if (error instanceof TaskManagementError || error instanceof InputValidationError) throw error;
    if (error instanceof TenantAccessError) throw new TaskNotFoundError();
    if (error?.code === "23514" && error?.constraint === "tasks_parent_no_cycle") {
      throw new InputValidationError("Subtask parent would create a cycle.");
    }
    if (error?.code === "23514" && ["tasks_active_project", "tasks_active_milestone", "comments_active_task"].includes(error?.constraint)) {
      throw new InputValidationError("The task, project, or milestone must be active for this operation.");
    }
    if (error?.code === "23503") {
      throw new InputValidationError("A referenced project, milestone, parent task, assignee, or task is unavailable.");
    }
    throw new TaskManagementUnavailableError();
  }
}

async function requireProject(client, organizationId, projectId, { active = false } = {}) {
  const result = await findProjectId(client, organizationId, projectId, { active });
  if (!result.rows[0]) throw new TaskNotFoundError();
}

async function requireTask(client, organizationId, taskId, { active = false, lock = false } = {}) {
  const result = await findTaskById(client, organizationId, taskId, { active, lock });
  if (!result.rows[0]) throw new TaskNotFoundError();
  return result.rows[0];
}

async function validateAssignment(client, organizationId, userId) {
  if (userId === null) return;
  const result = await hasOrganizationMembership(client, organizationId, userId);
  if (!result.rows[0]) throw new InputValidationError("Assignee must be an active member of this organization.");
}

async function validateTaskRelations(client, organizationId, projectId, { milestoneId, parentTaskId }) {
  if (milestoneId) {
    const milestone = await hasActiveMilestoneInProject(client, organizationId, projectId, milestoneId);
    if (!milestone.rows[0]) throw new InputValidationError("Milestone must belong to this active project.");
  }
  if (parentTaskId) {
    const parent = await hasActiveTaskInProject(client, organizationId, projectId, parentTaskId);
    if (!parent.rows[0]) throw new InputValidationError("Parent task must belong to this active project.");
  }
}

async function lockActiveTaskParents(client, organizationId, projectId, milestoneIds) {
  const project = await findProjectId(client, organizationId, projectId, { active: true });
  if (!project.rows[0]) throw new InputValidationError("Tasks require an active project.");

  const orderedMilestoneIds = [...new Set(milestoneIds.filter(Boolean))].sort();
  for (const milestoneId of orderedMilestoneIds) {
    const milestone = await findActiveMilestoneId(client, organizationId, projectId, milestoneId);
    if (!milestone.rows[0]) throw new InputValidationError("Tasks require an active milestone.");
  }
}

export async function listTasks(pool, auth, organizationId, projectId, requestedLimit) {
  const orgId = parseOrganizationId(organizationId);
  const project = parseOrganizationId(projectId);
  const limit = parseListLimitQuery(requestedLimit);
  return inTenant(pool, auth, orgId, async (client) => {
    await loadCurrentMembership(client, orgId);
    await requireProject(client, orgId, project);
    const result = await selectTasks(client, orgId, project, limit);
    return result.rows.map(toTask);
  });
}

export async function createTask(pool, auth, organizationId, projectId, input, { onCommitted } = {}) {
  const orgId = parseOrganizationId(organizationId);
  const project = parseOrganizationId(projectId);
  const values = parseTaskCreateInput(input);
  let actorId = null;
  const createdTask = await inTenant(pool, auth, orgId, async (client) => {
    const membership = await loadCurrentMembership(client, orgId);
    actorId = membership.actorId;
    requireProjectManager(membership.role);
    await requireProject(client, orgId, project, { active: true });
    await validateTaskRelations(client, orgId, project, values);
    await validateAssignment(client, orgId, values.assigneeUserId);
    const result = await insertTask(client, orgId, project, values, membership.actorId);
    return toTask(result.rows[0]);
  });
  await onCommitted?.({ kind: "created", task: createdTask, actorId });
  return createdTask;
}

export async function getTask(pool, auth, organizationId, taskId) {
  const orgId = parseOrganizationId(organizationId);
  const id = parseOrganizationId(taskId);
  return inTenant(pool, auth, orgId, async (client) => {
    await loadCurrentMembership(client, orgId);
    return toTask(await requireTask(client, orgId, id));
  });
}

export async function updateTask(pool, auth, organizationId, taskId, input, { onCommitted } = {}) {
  const orgId = parseOrganizationId(organizationId);
  const id = parseOrganizationId(taskId);
  const { expectedVersion, fields } = parseTaskPatch(input);
  let previousTask = null;
  let actorId = null;
  const updatedTask = await inTenant(pool, auth, orgId, async (client) => {
    const membership = await loadCurrentMembership(client, orgId);
    actorId = membership.actorId;
    const fieldNames = Object.keys(fields);
    const visibleTask = await requireTask(client, orgId, id);
    if (!canUpdateTask({
      role: membership.role, actorId: membership.actorId,
      assignedUserId: visibleTask.assignee_user_id, fields: fieldNames
    })) throw new TaskForbiddenError();

    const current = await requireTask(client, orgId, id, { lock: true });
    previousTask = toTask(current);
    const currentMembership = await loadCurrentMembership(client, orgId);
    actorId = currentMembership.actorId;
    if (!canUpdateTask({
      role: currentMembership.role, actorId: currentMembership.actorId,
      assignedUserId: current.assignee_user_id, fields: fieldNames
    })) throw new TaskForbiddenError();
    const currentVersion = Number(current.version);
    if (currentVersion !== expectedVersion) throw new TaskVersionConflictError(currentVersion);

    const nextMilestone = Object.hasOwn(fields, "milestoneId") ? fields.milestoneId : current.milestone_id;
    const nextParent = Object.hasOwn(fields, "parentTaskId") ? fields.parentTaskId : current.parent_task_id;
    await lockActiveTaskParents(client, orgId, current.project_id, [current.milestone_id, nextMilestone]);
    await validateTaskRelations(client, orgId, current.project_id, {
      milestoneId: nextMilestone, parentTaskId: nextParent
    });
    if (Object.hasOwn(fields, "assigneeUserId")) {
      await validateAssignment(client, orgId, fields.assigneeUserId);
    }

    const columns = {
      title: "title", description: "description", status: "status", priority: "priority",
      milestoneId: "milestone_id", parentTaskId: "parent_task_id",
      assigneeUserId: "assignee_user_id", dueDate: "due_date"
    };
    const values = [];
    const assignments = [];
    for (const [field, value] of Object.entries(fields)) {
      values.push(value);
      const parameter = `$${values.length + 3}`;
      if (field === "archived") {
        assignments.push(`archived_at = CASE WHEN ${parameter} THEN pg_catalog.statement_timestamp() ELSE NULL END`);
      } else {
        const column = columns[field];
        if (!column) throw new InputValidationError();
        assignments.push(`${column} = ${parameter}`);
      }
    }
    const result = await updateTaskByIdAndVersion(
      client, orgId, id, expectedVersion, assignments.join(", "), values
    );
    if (!result.rows[0]) throw new TaskVersionConflictError(currentVersion);
    const updated = result.rows[0];

    return toTask(updated);
  });
  await onCommitted?.({ kind: "updated", task: updatedTask, previousTask, actorId });
  return updatedTask;
}

export async function listTaskComments(pool, auth, organizationId, taskId, requestedPage) {
  const orgId = parseOrganizationId(organizationId);
  const id = parseOrganizationId(taskId);
  const { limit, cursor } = parseListPage(requestedPage);
  return inTenant(pool, auth, orgId, async (client) => {
    await loadCurrentMembership(client, orgId);
    await requireTask(client, orgId, id);
    const result = await selectTaskComments(client, orgId, id, { cursor, limit });
    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    return {
      items: rows.map((row) => ({
        id: row.id, taskId: row.task_id, authorUserId: row.author_user_id,
        body: row.body, createdAt: row.created_at
      })),
      nextCursor: hasMore ? makeTimestampCursor(rows.at(-1)) : null
    };
  });
}

export async function addTaskComment(pool, auth, organizationId, taskId, input, { onCommitted } = {}) {
  const orgId = parseOrganizationId(organizationId);
  const id = parseOrganizationId(taskId);
  const { body } = parseCommentInput(input);
  let projectId = null;
  let taskVersion = null;
  const comment = await inTenant(pool, auth, orgId, async (client) => {
    const membership = await loadCurrentMembership(client, orgId);
    const task = await requireTask(client, orgId, id, { active: true });
    projectId = task.project_id;
    taskVersion = Number(task.version);
    const result = await insertTaskComment(client, orgId, task.project_id, id, membership.actorId, body);
    const row = result.rows[0];
    return { id: row.id, taskId: row.task_id, authorUserId: row.author_user_id, body: row.body, createdAt: row.created_at };
  });
  await onCommitted?.({ organizationId: orgId, projectId, taskVersion, comment });
  return comment;
}

export async function listTaskActivity(pool, auth, organizationId, taskId, requestedPage) {
  const orgId = parseOrganizationId(organizationId);
  const id = parseOrganizationId(taskId);
  const { limit, cursor } = parseListPage(requestedPage);
  return inTenant(pool, auth, orgId, async (client) => {
    await loadCurrentMembership(client, orgId);
    await requireTask(client, orgId, id);
    const result = await selectTaskActivity(client, orgId, id, { cursor, limit });
    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    return {
      items: rows.map((row) => ({
        id: row.id, taskId: row.task_id, actorUserId: row.actor_user_id,
        eventType: row.event_type, taskVersion: Number(row.task_version),
        data: row.event_data, createdAt: row.created_at
      })),
      nextCursor: hasMore ? makeTimestampCursor(rows.at(-1)) : null
    };
  });
}
