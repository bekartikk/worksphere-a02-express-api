import { TenantAccessError, withTenantContext } from "../db/tenant-context.js";
import {
  TaskManagementError, TaskManagementUnavailableError, TaskNotFoundError,
  loadCurrentMembership, requireProjectManager
} from "../tasks/authorization.js";
import {
  InputValidationError, parseMilestoneInput, parseMilestonePatch, parseOrganizationId,
  parseListLimitQuery, parseProjectInput, parseProjectPatch
} from "../tasks/validation.js";
import {
  findProjectById, insertMilestone, insertProject, selectMilestones,
  selectProjects, updateMilestoneById, updateProjectById
} from "./repository.js";

function toProject(row) {
  return {
    id: row.id, organizationId: row.organization_id, name: row.name,
    description: row.description, status: row.status, createdBy: row.created_by,
    createdAt: row.created_at, updatedAt: row.updated_at, archivedAt: row.archived_at
  };
}

function toMilestone(row) {
  return {
    id: row.id, organizationId: row.organization_id, projectId: row.project_id,
    name: row.name, description: row.description, dueDate: row.due_date,
    position: row.position, status: row.status, createdBy: row.created_by,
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
    if (error?.code === "23514" && error?.constraint === "milestones_active_project") {
      throw new InputValidationError("Milestones can only be created under an active project.");
    }
    throw new TaskManagementUnavailableError();
  }
}

async function requireProject(client, organizationId, projectId, { active = false } = {}) {
  const result = await findProjectById(client, organizationId, projectId, { active });
  if (!result.rows[0]) throw new TaskNotFoundError();
  return result.rows[0];
}

function updateSet(fields, mapping, startAt) {
  const values = [];
  const assignments = [];
  for (const [field, value] of Object.entries(fields)) {
    values.push(value);
    const parameter = `$${startAt + values.length - 1}`;
    if (field === "archived") {
      assignments.push(`status = CASE WHEN ${parameter} THEN 'archived' ELSE 'active' END`);
      assignments.push(`archived_at = CASE WHEN ${parameter} THEN pg_catalog.statement_timestamp() ELSE NULL END`);
      continue;
    }
    const column = mapping[field];
    if (!column) throw new InputValidationError();
    assignments.push(`${column} = ${parameter}`);
  }
  return { assignments: assignments.join(", "), values };
}

export async function listProjects(pool, auth, organizationId, requestedLimit) {
  const orgId = parseOrganizationId(organizationId);
  const limit = parseListLimitQuery(requestedLimit);
  return inTenant(pool, auth, orgId, async (client) => {
    await loadCurrentMembership(client, orgId);
    const result = await selectProjects(client, orgId, limit);
    return result.rows.map(toProject);
  });
}

export async function createProject(pool, auth, organizationId, input) {
  const orgId = parseOrganizationId(organizationId);
  const values = parseProjectInput(input);
  return inTenant(pool, auth, orgId, async (client) => {
    const membership = await loadCurrentMembership(client, orgId);
    requireProjectManager(membership.role);
    const result = await insertProject(client, orgId, {
      name: values.name, description: values.description, actorId: membership.actorId
    });
    return toProject(result.rows[0]);
  });
}

export async function getProject(pool, auth, organizationId, projectId) {
  const orgId = parseOrganizationId(organizationId);
  const id = parseOrganizationId(projectId);
  return inTenant(pool, auth, orgId, async (client) => {
    await loadCurrentMembership(client, orgId);
    return toProject(await requireProject(client, orgId, id));
  });
}

export async function updateProject(pool, auth, organizationId, projectId, input) {
  const orgId = parseOrganizationId(organizationId);
  const id = parseOrganizationId(projectId);
  const fields = parseProjectPatch(input);
  const { assignments, values } = updateSet(fields, { name: "name", description: "description" }, 3);
  return inTenant(pool, auth, orgId, async (client) => {
    const membership = await loadCurrentMembership(client, orgId);
    requireProjectManager(membership.role);
    await requireProject(client, orgId, id);
    const result = await updateProjectById(client, orgId, id, assignments, values);
    if (!result.rows[0]) throw new TaskNotFoundError();
    return toProject(result.rows[0]);
  });
}

export async function listMilestones(pool, auth, organizationId, projectId, requestedLimit) {
  const orgId = parseOrganizationId(organizationId);
  const project = parseOrganizationId(projectId);
  const limit = parseListLimitQuery(requestedLimit);
  return inTenant(pool, auth, orgId, async (client) => {
    await loadCurrentMembership(client, orgId);
    await requireProject(client, orgId, project);
    const result = await selectMilestones(client, orgId, project, limit);
    return result.rows.map(toMilestone);
  });
}

export async function createMilestone(pool, auth, organizationId, projectId, input) {
  const orgId = parseOrganizationId(organizationId);
  const project = parseOrganizationId(projectId);
  const values = parseMilestoneInput(input);
  return inTenant(pool, auth, orgId, async (client) => {
    const membership = await loadCurrentMembership(client, orgId);
    requireProjectManager(membership.role);
    await requireProject(client, orgId, project, { active: true });
    const result = await insertMilestone(client, orgId, project, {
      name: values.name, description: values.description, dueDate: values.dueDate,
      position: values.position, actorId: membership.actorId
    });
    return toMilestone(result.rows[0]);
  });
}

export async function updateMilestone(pool, auth, organizationId, projectId, milestoneId, input) {
  const orgId = parseOrganizationId(organizationId);
  const project = parseOrganizationId(projectId);
  const milestone = parseOrganizationId(milestoneId);
  const fields = parseMilestonePatch(input);
  const { assignments, values } = updateSet(fields, {
    name: "name", description: "description", dueDate: "due_date", position: "position"
  }, 4);
  return inTenant(pool, auth, orgId, async (client) => {
    const membership = await loadCurrentMembership(client, orgId);
    requireProjectManager(membership.role);
    const parentProject = await requireProject(client, orgId, project);
    if (parentProject.archived_at !== null) {
      throw new InputValidationError("Milestones can only be updated under an active project.");
    }
    const result = await updateMilestoneById(client, orgId, project, milestone, assignments, values);
    if (!result.rows[0]) throw new TaskNotFoundError();
    return toMilestone(result.rows[0]);
  });
}
