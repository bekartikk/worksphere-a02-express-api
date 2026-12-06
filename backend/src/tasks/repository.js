const TASK_COLUMNS = `id, organization_id, project_id, milestone_id, parent_task_id, title,
  description, status, priority, assignee_user_id, due_date, version, created_by,
  created_at, updated_at, archived_at`;

export async function findProjectId(client, organizationId, projectId, { active = false } = {}) {
  return client.query(`
    SELECT id FROM public.projects
    WHERE organization_id = $1 AND id = $2 ${active ? "AND archived_at IS NULL" : ""}
  `, [organizationId, projectId]);
}

export async function findTaskById(client, organizationId, taskId, { active = false, lock = false } = {}) {
  return client.query(`
    SELECT ${TASK_COLUMNS} FROM public.tasks
    WHERE organization_id = $1 AND id = $2 ${active ? "AND archived_at IS NULL" : ""}
    ${lock ? "FOR UPDATE" : ""}
  `, [organizationId, taskId]);
}

export async function hasOrganizationMembership(client, organizationId, userId) {
  return client.query(`
    SELECT 1 FROM public.organization_memberships
    WHERE organization_id = $1 AND user_id = $2 LIMIT 1
  `, [organizationId, userId]);
}

export async function hasActiveMilestoneInProject(client, organizationId, projectId, milestoneId) {
  return client.query(`
    SELECT 1 FROM public.project_milestones
    WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND archived_at IS NULL
    LIMIT 1
  `, [organizationId, projectId, milestoneId]);
}

export async function hasActiveTaskInProject(client, organizationId, projectId, parentTaskId) {
  return client.query(`
    SELECT 1 FROM public.tasks
    WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND archived_at IS NULL
    LIMIT 1
  `, [organizationId, projectId, parentTaskId]);
}

export async function findActiveMilestoneId(client, organizationId, projectId, milestoneId) {
  return client.query(`
    SELECT id FROM public.project_milestones
    WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND archived_at IS NULL
  `, [organizationId, projectId, milestoneId]);
}

export async function selectTasks(client, organizationId, projectId, limit) {
  return client.query(`
    SELECT ${TASK_COLUMNS} FROM public.tasks
    WHERE organization_id = $1 AND project_id = $2 AND archived_at IS NULL
    ORDER BY created_at, id LIMIT $3
  `, [organizationId, projectId, limit]);
}

export async function insertTask(client, organizationId, projectId, values, actorId) {
  return client.query(`
    INSERT INTO public.tasks
      (organization_id, project_id, milestone_id, parent_task_id, title, description,
       status, priority, assignee_user_id, due_date, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING ${TASK_COLUMNS}
  `, [organizationId, projectId, values.milestoneId, values.parentTaskId, values.title,
      values.description, values.status, values.priority, values.assigneeUserId,
      values.dueDate, actorId]);
}

export async function updateTaskByIdAndVersion(
  client, organizationId, taskId, expectedVersion, assignmentsClause, values
) {
  return client.query(`
    UPDATE public.tasks SET ${assignmentsClause}
    WHERE organization_id = $1 AND id = $2 AND version = $3
    RETURNING ${TASK_COLUMNS}
  `, [organizationId, taskId, expectedVersion, ...values]);
}

export async function selectTaskComments(client, organizationId, taskId, { cursor, limit }) {
  return client.query(`
    SELECT id, task_id, author_user_id, body, created_at,
           created_at::text AS cursor_created_at
    FROM public.task_comments
    WHERE organization_id = $1 AND task_id = $2
      AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
    ORDER BY created_at DESC, id DESC LIMIT $5
  `, [organizationId, taskId, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1]);
}

export async function insertTaskComment(client, organizationId, projectId, taskId, authorUserId, body) {
  return client.query(`
    INSERT INTO public.task_comments (organization_id, project_id, task_id, author_user_id, body)
    VALUES ($1, $2, $3, $4, $5)
    RETURNING id, task_id, author_user_id, body, created_at
  `, [organizationId, projectId, taskId, authorUserId, body]);
}

export async function selectTaskActivity(client, organizationId, taskId, { cursor, limit }) {
  return client.query(`
    SELECT id, task_id, actor_user_id, event_type, task_version, event_data, created_at,
           created_at::text AS cursor_created_at
    FROM public.task_activity
    WHERE organization_id = $1 AND task_id = $2
      AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
    ORDER BY created_at DESC, id DESC LIMIT $5
  `, [organizationId, taskId, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1]);
}
