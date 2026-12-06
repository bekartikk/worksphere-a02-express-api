const ORGANIZATION_MANAGERS = new Set(["owner", "admin", "manager"]);
const MANAGEMENT_TASK_FIELDS = Object.freeze([
  "title", "description", "status", "priority", "milestoneId", "parentTaskId",
  "assigneeUserId", "dueDate", "archived"
]);

export class TaskManagementError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "TaskManagementError";
    this.status = status;
    this.code = code;
  }
}

export class TaskNotFoundError extends TaskManagementError {
  constructor() { super(404, "NOT_FOUND", "Resource not found."); this.name = "TaskNotFoundError"; }
}

export class TaskForbiddenError extends TaskManagementError {
  constructor() { super(403, "FORBIDDEN", "You do not have permission to perform this action."); this.name = "TaskForbiddenError"; }
}

export class TaskVersionConflictError extends TaskManagementError {
  constructor(currentVersion) {
    super(409, "TASK_VERSION_CONFLICT", "This task changed since you opened it. Reload and try again.");
    this.name = "TaskVersionConflictError";
    this.currentVersion = currentVersion;
  }
}

export class TaskManagementUnavailableError extends TaskManagementError {
  constructor() { super(503, "SERVICE_UNAVAILABLE", "Task management is temporarily unavailable."); this.name = "TaskManagementUnavailableError"; }
}

export function canManageProjects(role) {
  return ORGANIZATION_MANAGERS.has(role);
}

export function allowedTaskFields(role) {
  return Object.freeze(role === "member" ? ["status"] : ORGANIZATION_MANAGERS.has(role) ? [...MANAGEMENT_TASK_FIELDS] : []);
}

export function canUpdateTask({ role, actorId, assignedUserId, fields }) {
  const allowed = allowedTaskFields(role);
  if (!allowed.length || !Array.isArray(fields) || fields.some((field) => !allowed.includes(field))) return false;
  return role !== "member" || (typeof actorId === "string" && actorId === assignedUserId);
}

export async function loadCurrentMembership(client, organizationId) {
  const result = await client.query(`
    SELECT membership.role::text AS role,
           membership.user_id AS actor_id
    FROM public.organization_memberships AS membership
    WHERE membership.organization_id = $1
      AND membership.user_id = worksphere_auth.current_actor_id()
    LIMIT 1
  `, [organizationId]);
  const membership = result.rows[0];
  if (!membership || !["owner", "admin", "manager", "member"].includes(membership.role)) {
    throw new TaskNotFoundError();
  }
  return { role: membership.role, actorId: membership.actor_id };
}

export function requireProjectManager(role) {
  if (!canManageProjects(role)) throw new TaskForbiddenError();
}
