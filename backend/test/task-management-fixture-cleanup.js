const FIXTURE_COLLECTIONS = Object.freeze([
  "organizations", "users", "memberships", "sessions", "projects",
  "milestones", "tasks", "comments", "activity", "outbox"
]);

export function createTaskFixtureLedger() {
  return Object.fromEntries(FIXTURE_COLLECTIONS.map((collection) => [collection, []]));
}

export function rememberTaskFixture(ledger, collection, row) {
  if (!FIXTURE_COLLECTIONS.includes(collection) || !Array.isArray(ledger?.[collection]) ||
      !row || typeof row !== "object") {
    throw new TypeError("Invalid task integration fixture ledger entry.");
  }
  const key = row.id ?? `${row.organizationId}:${row.userId}`;
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("A task integration fixture must have a stable returned identity.");
  }
  if (!ledger[collection].some((entry) => (entry.id ?? `${entry.organizationId}:${entry.userId}`) === key)) {
    ledger[collection].push(Object.freeze({ ...row }));
  }
  return row;
}

const exactIds = (rows) => rows.map((row) => row.id);

export function buildTaskFixtureCleanupOperations(ledger) {
  return [
    {
      label: "notification outbox",
      sql: `DELETE FROM public.notification_outbox AS event
        USING unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS owned(id, task_id, organization_id)
        WHERE event.id = owned.id AND event.task_id = owned.task_id AND event.organization_id = owned.organization_id`,
      params: [exactIds(ledger.outbox), ledger.outbox.map((row) => row.taskId), ledger.outbox.map((row) => row.organizationId)]
    },
    {
      label: "task activity",
      sql: `DELETE FROM public.task_activity AS event
        USING unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS owned(id, task_id, organization_id)
        WHERE event.id = owned.id AND event.task_id = owned.task_id AND event.organization_id = owned.organization_id`,
      params: [exactIds(ledger.activity), ledger.activity.map((row) => row.taskId), ledger.activity.map((row) => row.organizationId)]
    },
    {
      label: "task comments",
      sql: `DELETE FROM public.task_comments AS comment
        USING unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS owned(id, task_id, organization_id)
        WHERE comment.id = owned.id AND comment.task_id = owned.task_id AND comment.organization_id = owned.organization_id`,
      params: [exactIds(ledger.comments), ledger.comments.map((row) => row.taskId), ledger.comments.map((row) => row.organizationId)]
    },
    {
      label: "milestones",
      sql: `DELETE FROM public.project_milestones AS milestone
        USING unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS owned(id, project_id, organization_id)
        WHERE milestone.id = owned.id AND milestone.project_id = owned.project_id AND milestone.organization_id = owned.organization_id`,
      params: [exactIds(ledger.milestones), ledger.milestones.map((row) => row.projectId), ledger.milestones.map((row) => row.organizationId)]
    },
    {
      label: "projects",
      sql: `DELETE FROM public.projects AS project
        USING unnest($1::uuid[], $2::uuid[]) AS owned(id, organization_id)
        WHERE project.id = owned.id AND project.organization_id = owned.organization_id`,
      params: [exactIds(ledger.projects), ledger.projects.map((row) => row.organizationId)]
    },
    {
      label: "organization memberships",
      sql: `DELETE FROM public.organization_memberships AS membership
        USING unnest($1::uuid[], $2::uuid[]) AS owned(organization_id, user_id)
        WHERE membership.organization_id = owned.organization_id AND membership.user_id = owned.user_id`,
      params: [ledger.memberships.map((row) => row.organizationId), ledger.memberships.map((row) => row.userId)]
    },
    {
      label: "user sessions",
      sql: `DELETE FROM public.user_sessions AS session
        USING unnest($1::uuid[], $2::uuid[]) AS owned(id, user_id)
        WHERE session.id = owned.id AND session.user_id = owned.user_id`,
      params: [exactIds(ledger.sessions), ledger.sessions.map((row) => row.userId)]
    },
    {
      label: "test users",
      sql: `DELETE FROM public.users AS user_record
        USING unnest($1::uuid[], $2::text[]) AS owned(id, email)
        WHERE user_record.id = owned.id AND user_record.email = owned.email`,
      params: [exactIds(ledger.users), ledger.users.map((row) => row.email)]
    },
    {
      label: "test organizations",
      sql: `DELETE FROM public.organizations AS organization
        USING unnest($1::uuid[], $2::text[]) AS owned(id, slug)
        WHERE organization.id = owned.id AND organization.slug = owned.slug`,
      params: [exactIds(ledger.organizations), ledger.organizations.map((row) => row.slug)]
    }
  ];
}
