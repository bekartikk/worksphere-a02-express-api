const PROJECT_COLUMNS = `id, organization_id, name, description, status, created_by, created_at, updated_at, archived_at`;
const MILESTONE_COLUMNS = `id, organization_id, project_id, name, description, due_date, position,
  status, created_by, created_at, updated_at, archived_at`;

export async function findProjectById(client, organizationId, projectId, { active = false } = {}) {
  return client.query(`
    SELECT ${PROJECT_COLUMNS} FROM public.projects
    WHERE organization_id = $1 AND id = $2 ${active ? "AND archived_at IS NULL" : ""}
  `, [organizationId, projectId]);
}

export async function selectProjects(client, organizationId, limit) {
  return client.query(`
    SELECT ${PROJECT_COLUMNS} FROM public.projects
    WHERE organization_id = $1 AND archived_at IS NULL
    ORDER BY updated_at DESC, id LIMIT $2
  `, [organizationId, limit]);
}

export async function insertProject(client, organizationId, { name, description, actorId }) {
  return client.query(`
    INSERT INTO public.projects (organization_id, name, description, created_by)
    VALUES ($1, $2, $3, $4)
    RETURNING ${PROJECT_COLUMNS}
  `, [organizationId, name, description, actorId]);
}

export async function updateProjectById(client, organizationId, projectId, assignments, values) {
  return client.query(`
    UPDATE public.projects SET ${assignments}
    WHERE organization_id = $1 AND id = $2
    RETURNING ${PROJECT_COLUMNS}
  `, [organizationId, projectId, ...values]);
}

export async function selectMilestones(client, organizationId, projectId, limit) {
  return client.query(`
    SELECT ${MILESTONE_COLUMNS} FROM public.project_milestones
    WHERE organization_id = $1 AND project_id = $2 AND archived_at IS NULL
    ORDER BY position, id LIMIT $3
  `, [organizationId, projectId, limit]);
}

export async function insertMilestone(client, organizationId, projectId, {
  name, description, dueDate, position, actorId
}) {
  return client.query(`
    INSERT INTO public.project_milestones
      (organization_id, project_id, name, description, due_date, position, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING ${MILESTONE_COLUMNS}
  `, [organizationId, projectId, name, description, dueDate, position, actorId]);
}

export async function updateMilestoneById(client, organizationId, projectId, milestoneId, assignments, values) {
  return client.query(`
    UPDATE public.project_milestones SET ${assignments}
    WHERE organization_id = $1 AND project_id = $2 AND id = $3
    RETURNING ${MILESTONE_COLUMNS}
  `, [organizationId, projectId, milestoneId, ...values]);
}
