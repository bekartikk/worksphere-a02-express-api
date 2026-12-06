-- WorkSphere task-management foundation. Forward-only; migrations 0001-0005
-- are immutable prerequisites. The migration runner owns this transaction.

-- Compile the exact 0004/0005 baseline policy definitions on temporary tables.
-- Migration 0006 compares PostgreSQL's own policy catalog deparse for these
-- expected policies with the live protected tables before permanent DDL. The
-- temporary oracle is transaction-scoped and disappears when the runner commits.
CREATE TEMP TABLE organizations (id uuid) ON COMMIT DROP;
CREATE TEMP TABLE users (id uuid) ON COMMIT DROP;
CREATE TEMP TABLE organization_memberships (organization_id uuid, user_id uuid) ON COMMIT DROP;
CREATE TEMP TABLE user_sessions (id uuid) ON COMMIT DROP;
CREATE TEMP TABLE login_ticket_keys (placeholder boolean) ON COMMIT DROP;
CREATE TEMP TABLE login_ticket_nonces (placeholder boolean) ON COMMIT DROP;
CREATE TEMP TABLE platform_admin_grants (placeholder boolean) ON COMMIT DROP;

ALTER TABLE pg_temp.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.login_ticket_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.login_ticket_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.platform_admin_grants ENABLE ROW LEVEL SECURITY;

CREATE POLICY ws_internal_owner_access ON pg_temp.organizations TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY organizations_member_read ON pg_temp.organizations
  FOR SELECT TO worksphere_app
  USING (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(id));
CREATE POLICY organizations_admin_update ON pg_temp.organizations
  FOR UPDATE TO worksphere_app
  USING (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(id))
  WITH CHECK (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(id));

CREATE POLICY ws_internal_owner_access ON pg_temp.users TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY users_self_read ON pg_temp.users FOR SELECT TO worksphere_app
  USING (id = worksphere_auth.current_actor_id());

CREATE POLICY ws_internal_owner_access ON pg_temp.organization_memberships TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY memberships_self_or_member_read ON pg_temp.organization_memberships
  FOR SELECT TO worksphere_app
  USING (user_id = worksphere_auth.current_actor_id() OR (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)));

CREATE POLICY ws_internal_owner_access ON pg_temp.user_sessions TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON pg_temp.login_ticket_keys TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON pg_temp.login_ticket_nonces TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY platform_admin_grants_migrator_only ON pg_temp.platform_admin_grants
  FOR ALL TO worksphere_migrator USING (true) WITH CHECK (true);

DO $preconditions$
DECLARE
  role_count integer;
  protected_count integer;
  auth_protected_count integer;
  membership_unique boolean;
BEGIN
  IF current_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'Migration 0006 must run as worksphere_migrator';
  END IF;

  SELECT pg_catalog.count(*) INTO role_count
  FROM pg_catalog.pg_roles AS role
  WHERE role.rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator')
    AND role.rolcanlogin
    AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
    AND NOT role.rolbypassrls AND NOT role.rolinherit AND NOT role.rolreplication;
  IF role_count <> 3 THEN
    RAISE EXCEPTION 'Migration 0006 requires the existing restricted WorkSphere roles';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members AS membership
    WHERE (
      membership.member IN (
        SELECT oid FROM pg_catalog.pg_roles
        WHERE rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator')
      ) OR membership.roleid IN (
        SELECT oid FROM pg_catalog.pg_roles
        WHERE rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator')
      )
    )
    AND NOT COALESCE(
      membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'neondb_owner')
      AND membership.grantor = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'cloud_admin')
      AND membership.admin_option
      AND NOT membership.inherit_option
      AND NOT membership.set_option
      AND membership.roleid IN (
        SELECT oid FROM pg_catalog.pg_roles
        WHERE rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator')
      ),
      false
    )
  ) THEN
    RAISE EXCEPTION 'Migration 0006 requires isolated WorkSphere roles with no role memberships';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace AS namespace
    WHERE namespace.nspname = 'worksphere_auth'
      AND namespace.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace AS namespace
    WHERE namespace.nspname = 'worksphere_meta'
      AND namespace.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')
  ) THEN
    RAISE EXCEPTION 'Migration 0006 requires the existing migration and authentication schemas';
  END IF;

  SELECT pg_catalog.count(*) INTO protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('organizations', 'users', 'organization_memberships', 'user_sessions')
    AND relation.relkind IN ('r', 'p') AND relation.relrowsecurity AND relation.relforcerowsecurity
    AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  IF protected_count <> 4 THEN
    RAISE EXCEPTION 'Migration 0006 requires the four existing identity/session tables to remain owned and FORCE RLS protected';
  END IF;

  SELECT pg_catalog.count(*) INTO auth_protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'worksphere_auth'
    AND relation.relname IN ('login_ticket_keys', 'login_ticket_nonces', 'platform_admin_grants')
    AND relation.relkind IN ('r', 'p') AND relation.relrowsecurity AND relation.relforcerowsecurity
    AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  IF auth_protected_count <> 3 THEN
    RAISE EXCEPTION 'Migration 0006 requires the existing auth and platform-admin tables to remain owned and FORCE RLS protected';
  END IF;

  IF pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.can_manage_current_organization(uuid)') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.list_current_organizations()') IS NULL OR
     pg_catalog.to_regprocedure('public.gen_random_uuid()') IS NULL THEN
    RAISE EXCEPTION 'Migration 0006 requires the session-backed identity and organization authorization functions';
  END IF;

  IF NOT pg_catalog.has_schema_privilege('worksphere_app', 'public', 'USAGE') OR
     pg_catalog.has_schema_privilege('worksphere_app', 'public', 'CREATE') OR
     pg_catalog.has_database_privilege('worksphere_app', pg_catalog.current_database(), 'CREATE') OR
     pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_meta', 'USAGE') OR
     pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_auth', 'CREATE') OR
     NOT pg_catalog.has_schema_privilege('worksphere_migrator', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Migration 0006 requires the existing least-privilege application and migration schema grants';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.organization_memberships'::regclass
      AND constraint_record.contype = 'u'
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid) = 'UNIQUE (organization_id, user_id)'
  ) INTO membership_unique;
  IF NOT membership_unique THEN
    RAISE EXCEPTION 'Migration 0006 requires the unique organization membership key';
  END IF;

  -- Compare the complete policy definition against the temporary policies
  -- compiled from migrations 0004/0005. This rejects same-name broadening,
  -- modified roles/commands/checks, missing rows, and extra permissive rows.
  IF EXISTS (
    WITH expected_targets(target_schema, target_table) AS (
      VALUES
        ('public', 'organizations'), ('public', 'users'),
        ('public', 'organization_memberships'), ('public', 'user_sessions'),
        ('worksphere_auth', 'login_ticket_keys'), ('worksphere_auth', 'login_ticket_nonces'),
        ('worksphere_auth', 'platform_admin_grants')
    ),
    expected AS (
      SELECT target.target_schema, target.target_table, policy.policyname,
             policy.permissive, policy.roles, policy.cmd, policy.qual, policy.with_check
      FROM expected_targets AS target
      JOIN pg_catalog.pg_policies AS policy ON policy.tablename = target.target_table
      WHERE policy.schemaname = (
        SELECT namespace.nspname FROM pg_catalog.pg_namespace AS namespace
        WHERE namespace.oid = pg_catalog.pg_my_temp_schema()
      )
    ),
    actual AS (
      SELECT policy.schemaname AS target_schema, policy.tablename AS target_table,
             policy.policyname, policy.permissive, policy.roles, policy.cmd,
             policy.qual, policy.with_check
      FROM pg_catalog.pg_policies AS policy
      JOIN expected_targets AS target
        ON target.target_schema = policy.schemaname
       AND target.target_table = policy.tablename
    )
    SELECT 1
    FROM expected FULL OUTER JOIN actual
      ON actual.target_schema = expected.target_schema
     AND actual.target_table = expected.target_table
     AND actual.policyname = expected.policyname
    WHERE expected.policyname IS NULL OR actual.policyname IS NULL
       OR expected.permissive IS DISTINCT FROM actual.permissive
       OR expected.roles IS DISTINCT FROM actual.roles
       OR expected.cmd IS DISTINCT FROM actual.cmd
       OR expected.qual IS DISTINCT FROM actual.qual
       OR expected.with_check IS DISTINCT FROM actual.with_check
  ) THEN
    RAISE EXCEPTION 'Migration 0006 requires exact migration 0004/0005 RLS policy definitions';
  END IF;

  IF pg_catalog.to_regclass('public.projects') IS NOT NULL OR
     pg_catalog.to_regclass('public.project_milestones') IS NOT NULL OR
     pg_catalog.to_regclass('public.tasks') IS NOT NULL OR
     pg_catalog.to_regclass('public.task_comments') IS NOT NULL OR
     pg_catalog.to_regclass('public.task_activity') IS NOT NULL OR
     pg_catalog.to_regclass('public.notification_outbox') IS NOT NULL OR
     pg_catalog.to_regprocedure('public.validate_task_write()') IS NOT NULL OR
     pg_catalog.to_regprocedure('public.enforce_task_role_write()') IS NOT NULL OR
     pg_catalog.to_regprocedure('public.touch_task_management_updated_at()') IS NOT NULL OR
     pg_catalog.to_regprocedure('public.record_task_activity()') IS NOT NULL OR
     pg_catalog.to_regprocedure('public.record_comment_activity()') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0006 found an existing task-management artifact; refusing to adopt it';
  END IF;
END
$preconditions$;

CREATE TABLE public.projects (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  name varchar(160) NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 160),
  description text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  archived_at timestamptz,
  CONSTRAINT projects_archive_state CHECK ((status = 'archived') = (archived_at IS NOT NULL)),
  CONSTRAINT projects_created_by_fk FOREIGN KEY (created_by)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT projects_id_organization_unique UNIQUE (id, organization_id)
);

CREATE TABLE public.project_milestones (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name varchar(160) NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 160),
  description text,
  due_date date,
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  archived_at timestamptz,
  CONSTRAINT milestones_archive_state CHECK ((status = 'archived') = (archived_at IS NOT NULL)),
  CONSTRAINT milestones_created_by_fk FOREIGN KEY (created_by)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT milestones_project_fk FOREIGN KEY (project_id, organization_id)
    REFERENCES public.projects(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT milestones_id_project_organization_unique UNIQUE (id, project_id, organization_id)
);

CREATE TABLE public.tasks (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  milestone_id uuid,
  parent_task_id uuid,
  title varchar(240) NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 240),
  description text,
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'blocked', 'done')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  assignee_user_id uuid,
  due_date date,
  -- The API uses JavaScript safe integers for expectedVersion.
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  archived_at timestamptz,
  CONSTRAINT tasks_project_fk FOREIGN KEY (project_id, organization_id)
    REFERENCES public.projects(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT tasks_milestone_fk FOREIGN KEY (milestone_id, project_id, organization_id)
    REFERENCES public.project_milestones(id, project_id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT tasks_parent_fk FOREIGN KEY (parent_task_id, organization_id, project_id)
    REFERENCES public.tasks(id, organization_id, project_id) ON DELETE RESTRICT,
  CONSTRAINT tasks_assignee_membership_fk FOREIGN KEY (organization_id, assignee_user_id)
    REFERENCES public.organization_memberships(organization_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT tasks_created_by_fk FOREIGN KEY (created_by)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT tasks_id_organization_unique UNIQUE (id, organization_id),
  CONSTRAINT tasks_id_organization_project_unique UNIQUE (id, organization_id, project_id)
);

CREATE TABLE public.task_comments (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  author_user_id uuid NOT NULL,
  body text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(body)) BETWEEN 1 AND 10000),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  CONSTRAINT comments_author_fk FOREIGN KEY (author_user_id)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT comments_task_fk FOREIGN KEY (task_id, organization_id, project_id)
    REFERENCES public.tasks(id, organization_id, project_id) ON DELETE RESTRICT
);

CREATE TABLE public.task_activity (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('task.created', 'task.updated', 'task.archived', 'task.comment_added')),
  task_version bigint NOT NULL CHECK (task_version > 0),
  event_data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(event_data) = 'object'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  CONSTRAINT activity_actor_fk FOREIGN KEY (actor_user_id)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT activity_task_fk FOREIGN KEY (task_id, organization_id, project_id)
    REFERENCES public.tasks(id, organization_id, project_id) ON DELETE RESTRICT
);

CREATE TABLE public.notification_outbox (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  task_id uuid NOT NULL,
  project_id uuid NOT NULL,
  recipient_user_id uuid NOT NULL,
  created_by_user_id uuid NOT NULL,
  idempotency_key varchar(255) NOT NULL CHECK (
    idempotency_key = pg_catalog.btrim(idempotency_key) AND pg_catalog.length(idempotency_key) BETWEEN 1 AND 255
  ),
  event_type text NOT NULL CHECK (event_type IN ('task.assigned', 'task.status_changed')),
  task_version bigint NOT NULL CHECK (task_version > 0),
  event_data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(event_data) = 'object'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  available_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  claimed_until timestamptz,
  delivered_at timestamptz,
  last_error_code text,
  CONSTRAINT outbox_recipient_fk FOREIGN KEY (recipient_user_id)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT outbox_created_by_fk FOREIGN KEY (created_by_user_id)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT outbox_task_fk FOREIGN KEY (task_id, organization_id, project_id)
    REFERENCES public.tasks(id, organization_id, project_id) ON DELETE RESTRICT,
  CONSTRAINT outbox_idempotency_unique UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX projects_org_active_updated_idx
  ON public.projects (organization_id, updated_at DESC, id) WHERE archived_at IS NULL;
CREATE INDEX milestones_org_project_position_idx
  ON public.project_milestones (organization_id, project_id, position, id) WHERE archived_at IS NULL;
CREATE INDEX tasks_org_project_status_due_idx
  ON public.tasks (organization_id, project_id, status, due_date, id) WHERE archived_at IS NULL;
CREATE INDEX tasks_org_assignee_status_idx
  ON public.tasks (organization_id, assignee_user_id, status, due_date, id) WHERE archived_at IS NULL;
CREATE INDEX tasks_parent_idx ON public.tasks (organization_id, project_id, parent_task_id) WHERE parent_task_id IS NOT NULL;
CREATE INDEX comments_task_created_idx ON public.task_comments (organization_id, task_id, created_at, id);
CREATE INDEX activity_task_created_idx ON public.task_activity (organization_id, task_id, created_at DESC, id DESC);
CREATE INDEX outbox_ready_idx ON public.notification_outbox (available_at, id)
  WHERE delivered_at IS NULL;

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_milestones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_milestones FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_comments FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_activity FORCE ROW LEVEL SECURITY;
ALTER TABLE public.notification_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_outbox FORCE ROW LEVEL SECURITY;

-- The application role is not a table owner and is not a member of the
-- migration role. This owner-only policy lets fixed SECURITY DEFINER triggers
-- operate under FORCE RLS, like the audited internal-owner policy in 0004.
CREATE POLICY ws_internal_owner_access ON public.projects TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.project_milestones TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.tasks TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.task_comments TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.task_activity TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.notification_outbox TO worksphere_migrator USING (true) WITH CHECK (true);

CREATE POLICY projects_member_read ON public.projects FOR SELECT TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)
  );
CREATE POLICY projects_manager_insert ON public.projects FOR INSERT TO worksphere_app
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND created_by = worksphere_auth.current_actor_id()
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = projects.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  );
CREATE POLICY projects_manager_update ON public.projects FOR UPDATE TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = projects.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  )
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = projects.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  );

CREATE POLICY milestones_member_read ON public.project_milestones FOR SELECT TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)
  );
CREATE POLICY milestones_manager_insert ON public.project_milestones FOR INSERT TO worksphere_app
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND created_by = worksphere_auth.current_actor_id()
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = project_milestones.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  );
CREATE POLICY milestones_manager_update ON public.project_milestones FOR UPDATE TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = project_milestones.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  )
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = project_milestones.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  );

CREATE POLICY tasks_member_read ON public.tasks FOR SELECT TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)
  );
CREATE POLICY tasks_manager_insert ON public.tasks FOR INSERT TO worksphere_app
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND created_by = worksphere_auth.current_actor_id()
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  );
CREATE POLICY tasks_manager_update ON public.tasks FOR UPDATE TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  )
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
    )
  );
CREATE POLICY tasks_assigned_member_update ON public.tasks FOR UPDATE TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND assignee_user_id = worksphere_auth.current_actor_id()
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role = 'member'::public.membership_role
    )
  )
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND assignee_user_id = worksphere_auth.current_actor_id()
    AND EXISTS (
      SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role = 'member'::public.membership_role
    )
  );

CREATE POLICY comments_member_read ON public.task_comments FOR SELECT TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)
  );
CREATE POLICY comments_member_insert ON public.task_comments FOR INSERT TO worksphere_app
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND author_user_id = worksphere_auth.current_actor_id()
    AND worksphere_auth.is_current_member(organization_id)
  );

CREATE POLICY activity_member_read ON public.task_activity FOR SELECT TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)
  );

-- Child creation checks are enforced in PostgreSQL as well as in services.
-- These invoker functions see the caller's RLS-filtered parent rows and take
-- share locks so a concurrent archive cannot race past the lifecycle check.
CREATE FUNCTION public.validate_milestone_project_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = on
AS $function$
DECLARE
  project_archived_at timestamptz;
BEGIN
  SELECT project.archived_at INTO project_archived_at
  FROM public.projects AS project
  WHERE project.id = NEW.project_id
    AND project.organization_id = NEW.organization_id
  FOR SHARE;
  IF NOT FOUND OR project_archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Milestones require an active project'
      USING ERRCODE = '23514', CONSTRAINT = 'milestones_active_project';
  END IF;
  RETURN NEW;
END
$function$;

CREATE FUNCTION public.validate_task_comment_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
SET row_security = on
AS $function$
DECLARE
  task_archived_at timestamptz;
BEGIN
  SELECT task.archived_at INTO task_archived_at
  FROM public.tasks AS task
  WHERE task.id = NEW.task_id
    AND task.organization_id = NEW.organization_id
    AND task.project_id = NEW.project_id
  FOR SHARE;
  IF NOT FOUND OR task_archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Comments require an active task'
      USING ERRCODE = '23514', CONSTRAINT = 'comments_active_task';
  END IF;
  RETURN NEW;
END
$function$;

CREATE FUNCTION public.validate_task_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid;
  actor_role text;
  configured_organization text;
  has_cycle boolean;
  parent_changed boolean;
  parent_archived_at timestamptz;
  milestone_archived_at timestamptz;
  milestone_ids uuid[];
  milestone_to_lock uuid;
BEGIN
  actor_id := worksphere_auth.current_actor_id();
  configured_organization := NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '');
  SELECT membership.role::text INTO actor_role
  FROM public.organization_memberships AS membership
  WHERE membership.organization_id = NEW.organization_id
    AND membership.user_id = actor_id
  LIMIT 1;
  IF actor_id IS NULL OR actor_role IS NULL OR
     configured_organization IS DISTINCT FROM NEW.organization_id::text THEN
    RAISE EXCEPTION 'Task write requires an active organization member' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF actor_role NOT IN ('owner', 'admin', 'manager') THEN
      RAISE EXCEPTION 'Only organization managers may create tasks' USING ERRCODE = '42501';
    END IF;
    IF NEW.version <> 1 OR NEW.created_by IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'Invalid initial task version or actor' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR
       NEW.organization_id IS DISTINCT FROM OLD.organization_id OR
       NEW.project_id IS DISTINCT FROM OLD.project_id OR
       NEW.created_by IS DISTINCT FROM OLD.created_by OR
       NEW.created_at IS DISTINCT FROM OLD.created_at OR
       NEW.version IS DISTINCT FROM OLD.version THEN
      RAISE EXCEPTION 'Task identity and version are immutable to callers' USING ERRCODE = '23514';
    END IF;
    IF actor_role IN ('owner', 'admin', 'manager') THEN
      NULL;
    ELSIF actor_role = 'member' THEN
      IF OLD.assignee_user_id IS DISTINCT FROM actor_id OR
         NEW.title IS DISTINCT FROM OLD.title OR
         NEW.description IS DISTINCT FROM OLD.description OR
         NEW.priority IS DISTINCT FROM OLD.priority OR
         NEW.milestone_id IS DISTINCT FROM OLD.milestone_id OR
         NEW.parent_task_id IS DISTINCT FROM OLD.parent_task_id OR
         NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id OR
         NEW.due_date IS DISTINCT FROM OLD.due_date OR
         NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
        RAISE EXCEPTION 'Members may only update status on tasks assigned to them' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'Task write requires an authorized organization role' USING ERRCODE = '42501';
    END IF;
    -- The caller cannot choose version or audit timestamps through direct SQL.
    NEW.version := OLD.version + 1;
    NEW.updated_at := pg_catalog.statement_timestamp();
  END IF;

  -- INSERT and UPDATE both require active parents. Lock project first, then
  -- milestone, so a concurrent archive either waits for this write or is
  -- observed here before task data/version/activity/outbox can be committed.
  SELECT project.archived_at INTO parent_archived_at
  FROM public.projects AS project
  WHERE project.id = NEW.project_id AND project.organization_id = NEW.organization_id
  FOR SHARE;
  IF NOT FOUND OR parent_archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Tasks require an active project'
      USING ERRCODE = '23514', CONSTRAINT = 'tasks_active_project';
  END IF;
  IF TG_OP = 'INSERT' THEN
    milestone_ids := ARRAY[NEW.milestone_id];
  ELSE
    milestone_ids := ARRAY[OLD.milestone_id, NEW.milestone_id];
  END IF;
  FOR milestone_to_lock IN
    SELECT DISTINCT candidate.id
    FROM pg_catalog.unnest(milestone_ids) AS candidate(id)
    WHERE candidate.id IS NOT NULL
    ORDER BY candidate.id
  LOOP
    SELECT milestone.archived_at INTO milestone_archived_at
    FROM public.project_milestones AS milestone
    WHERE milestone.id = milestone_to_lock
      AND milestone.project_id = NEW.project_id
      AND milestone.organization_id = NEW.organization_id
    FOR SHARE;
    IF NOT FOUND OR milestone_archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Tasks require an active milestone in the same project'
        USING ERRCODE = '23514', CONSTRAINT = 'tasks_active_milestone';
    END IF;
  END LOOP;

  IF TG_OP = 'INSERT' THEN
    parent_changed := NEW.parent_task_id IS NOT NULL;
  ELSE
    parent_changed := NEW.parent_task_id IS DISTINCT FROM OLD.parent_task_id;
  END IF;
  IF parent_changed AND NEW.parent_task_id IS NOT NULL THEN
    -- Serialize reparenting within an organization so concurrent moves cannot
    -- create a cycle through a write-skew race.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(NEW.organization_id::text, 6142301)
    );
    WITH RECURSIVE ancestors(task_id, parent_task_id, visited, chain_cycle) AS (
      SELECT parent.id, parent.parent_task_id, ARRAY[parent.id]::uuid[], parent.id = NEW.id
      FROM public.tasks AS parent
      WHERE parent.id = NEW.parent_task_id
        AND parent.organization_id = NEW.organization_id
        AND parent.project_id = NEW.project_id
      UNION ALL
      SELECT parent.id, parent.parent_task_id, ancestors.visited || parent.id,
             parent.id = NEW.id OR parent.id = ANY(ancestors.visited)
      FROM ancestors
      JOIN public.tasks AS parent ON parent.id = ancestors.parent_task_id
        AND parent.organization_id = NEW.organization_id
        AND parent.project_id = NEW.project_id
      WHERE NOT ancestors.chain_cycle
    )
    SELECT EXISTS (SELECT 1 FROM ancestors WHERE task_id = NEW.id OR chain_cycle)
    INTO has_cycle;
    IF has_cycle THEN
      RAISE EXCEPTION 'Subtask parent would create a cycle'
        USING ERRCODE = '23514', CONSTRAINT = 'tasks_parent_no_cycle';
    END IF;
  END IF;
  RETURN NEW;
END
$function$;

CREATE FUNCTION public.touch_task_management_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  NEW.updated_at := pg_catalog.statement_timestamp();
  RETURN NEW;
END
$function$;

CREATE FUNCTION public.record_task_activity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid;
  event_name text;
  event_version bigint;
  event_values jsonb;
  changed_fields text[] := ARRAY[]::text[];
  notification_key text;
BEGIN
  actor_id := worksphere_auth.current_actor_id();
  IF actor_id IS NULL OR NOT worksphere_auth.is_current_member(NEW.organization_id) THEN
    RAISE EXCEPTION 'Task activity requires an active organization member' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    event_name := 'task.created';
    event_version := NEW.version;
    changed_fields := ARRAY['created']::text[];
    event_values := pg_catalog.jsonb_build_object('changedFields', pg_catalog.to_jsonb(changed_fields));
  ELSE
    event_name := CASE WHEN OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL
      THEN 'task.archived' ELSE 'task.updated' END;
    event_version := NEW.version;
    event_values := '{}'::jsonb;
    IF NEW.title IS DISTINCT FROM OLD.title THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'title');
      event_values := event_values || pg_catalog.jsonb_build_object('title', pg_catalog.jsonb_build_object('before', OLD.title, 'after', NEW.title));
    END IF;
    IF NEW.description IS DISTINCT FROM OLD.description THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'description');
      event_values := event_values || pg_catalog.jsonb_build_object('description', pg_catalog.jsonb_build_object('changed', true));
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'status');
      event_values := event_values || pg_catalog.jsonb_build_object('status', pg_catalog.jsonb_build_object('before', OLD.status, 'after', NEW.status));
    END IF;
    IF NEW.priority IS DISTINCT FROM OLD.priority THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'priority');
      event_values := event_values || pg_catalog.jsonb_build_object('priority', pg_catalog.jsonb_build_object('before', OLD.priority, 'after', NEW.priority));
    END IF;
    IF NEW.milestone_id IS DISTINCT FROM OLD.milestone_id THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'milestoneId');
      event_values := event_values || pg_catalog.jsonb_build_object('milestoneId', pg_catalog.jsonb_build_object('before', OLD.milestone_id, 'after', NEW.milestone_id));
    END IF;
    IF NEW.parent_task_id IS DISTINCT FROM OLD.parent_task_id THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'parentTaskId');
      event_values := event_values || pg_catalog.jsonb_build_object('parentTaskId', pg_catalog.jsonb_build_object('before', OLD.parent_task_id, 'after', NEW.parent_task_id));
    END IF;
    IF NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'assigneeUserId');
      event_values := event_values || pg_catalog.jsonb_build_object('assigneeUserId', pg_catalog.jsonb_build_object('before', OLD.assignee_user_id, 'after', NEW.assignee_user_id));
    END IF;
    IF NEW.due_date IS DISTINCT FROM OLD.due_date THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'dueDate');
      event_values := event_values || pg_catalog.jsonb_build_object('dueDate', pg_catalog.jsonb_build_object('before', OLD.due_date, 'after', NEW.due_date));
    END IF;
    IF NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
      changed_fields := pg_catalog.array_append(changed_fields, 'archived');
      event_values := event_values || pg_catalog.jsonb_build_object('archived', pg_catalog.jsonb_build_object('before', OLD.archived_at IS NOT NULL, 'after', NEW.archived_at IS NOT NULL));
    END IF;
    event_values := pg_catalog.jsonb_build_object('changedFields', pg_catalog.to_jsonb(changed_fields)) || event_values;
  END IF;
  INSERT INTO public.task_activity
    (organization_id, project_id, task_id, actor_user_id, event_type, task_version, event_data)
  VALUES
    (NEW.organization_id, NEW.project_id, NEW.id, actor_id, event_name, event_version, event_values);

  IF TG_OP = 'INSERT' AND NEW.assignee_user_id IS NOT NULL THEN
    notification_key := 'task:' || NEW.id::text || ':v' || NEW.version::text ||
                        ':task.assigned:' || NEW.assignee_user_id::text;
    INSERT INTO public.notification_outbox
      (organization_id, task_id, project_id, recipient_user_id, created_by_user_id,
       idempotency_key, event_type, task_version, event_data)
    VALUES (
      NEW.organization_id, NEW.id, NEW.project_id, NEW.assignee_user_id, actor_id,
      notification_key, 'task.assigned', NEW.version,
      pg_catalog.jsonb_build_object('taskId', NEW.id, 'taskVersion', NEW.version, 'eventType', 'task.assigned')
    )
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id AND NEW.assignee_user_id IS NOT NULL THEN
      notification_key := 'task:' || NEW.id::text || ':v' || NEW.version::text ||
                          ':task.assigned:' || NEW.assignee_user_id::text;
      INSERT INTO public.notification_outbox
        (organization_id, task_id, project_id, recipient_user_id, created_by_user_id,
         idempotency_key, event_type, task_version, event_data)
      VALUES (
        NEW.organization_id, NEW.id, NEW.project_id, NEW.assignee_user_id, actor_id,
        notification_key, 'task.assigned', NEW.version,
        pg_catalog.jsonb_build_object('taskId', NEW.id, 'taskVersion', NEW.version, 'eventType', 'task.assigned')
      )
      ON CONFLICT (organization_id, idempotency_key) DO NOTHING;
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.assignee_user_id IS NOT NULL THEN
      notification_key := 'task:' || NEW.id::text || ':v' || NEW.version::text ||
                          ':task.status_changed:' || NEW.assignee_user_id::text;
      INSERT INTO public.notification_outbox
        (organization_id, task_id, project_id, recipient_user_id, created_by_user_id,
         idempotency_key, event_type, task_version, event_data)
      VALUES (
        NEW.organization_id, NEW.id, NEW.project_id, NEW.assignee_user_id, actor_id,
        notification_key, 'task.status_changed', NEW.version,
        pg_catalog.jsonb_build_object('taskId', NEW.id, 'taskVersion', NEW.version, 'eventType', 'task.status_changed')
      )
      ON CONFLICT (organization_id, idempotency_key) DO NOTHING;
    END IF;
  END IF;
  RETURN NEW;
END
$function$;

CREATE FUNCTION public.record_comment_activity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid;
  current_version bigint;
BEGIN
  actor_id := worksphere_auth.current_actor_id();
  IF actor_id IS NULL OR NEW.author_user_id IS DISTINCT FROM actor_id OR
     NOT worksphere_auth.is_current_member(NEW.organization_id) THEN
    RAISE EXCEPTION 'Comment activity requires the authenticated organization member' USING ERRCODE = '42501';
  END IF;
  SELECT task.version INTO current_version
  FROM public.tasks AS task
  WHERE task.id = NEW.task_id AND task.organization_id = NEW.organization_id;
  IF current_version IS NULL THEN
    RAISE EXCEPTION 'Task not found for comment activity' USING ERRCODE = '23503';
  END IF;
  INSERT INTO public.task_activity
    (organization_id, project_id, task_id, actor_user_id, event_type, task_version, event_data)
  VALUES (
    NEW.organization_id, NEW.project_id, NEW.task_id, actor_id,
    'task.comment_added', current_version,
    pg_catalog.jsonb_build_object('commentId', NEW.id)
  );
  RETURN NEW;
END
$function$;

ALTER FUNCTION public.validate_task_write() OWNER TO worksphere_migrator;
ALTER FUNCTION public.validate_milestone_project_lifecycle() OWNER TO worksphere_migrator;
ALTER FUNCTION public.validate_task_comment_lifecycle() OWNER TO worksphere_migrator;
ALTER FUNCTION public.record_task_activity() OWNER TO worksphere_migrator;
ALTER FUNCTION public.record_comment_activity() OWNER TO worksphere_migrator;
ALTER FUNCTION public.touch_task_management_updated_at() OWNER TO worksphere_migrator;
REVOKE ALL ON FUNCTION public.validate_task_write() FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION public.validate_milestone_project_lifecycle() FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION public.validate_task_comment_lifecycle() FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION public.record_task_activity() FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION public.record_comment_activity() FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION public.touch_task_management_updated_at() FROM PUBLIC, worksphere_app, worksphere_authn;

CREATE TRIGGER tasks_validate_write
  BEFORE INSERT OR UPDATE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.validate_task_write();
CREATE TRIGGER milestones_validate_project_lifecycle
  BEFORE INSERT ON public.project_milestones
  FOR EACH ROW EXECUTE FUNCTION public.validate_milestone_project_lifecycle();
CREATE TRIGGER comments_validate_active_task
  BEFORE INSERT ON public.task_comments
  FOR EACH ROW EXECUTE FUNCTION public.validate_task_comment_lifecycle();
CREATE TRIGGER tasks_record_activity
  AFTER INSERT OR UPDATE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.record_task_activity();
CREATE TRIGGER comments_record_activity
  AFTER INSERT ON public.task_comments
  FOR EACH ROW EXECUTE FUNCTION public.record_comment_activity();
CREATE TRIGGER projects_touch_updated_at
  BEFORE UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.touch_task_management_updated_at();
CREATE TRIGGER milestones_touch_updated_at
  BEFORE UPDATE ON public.project_milestones
  FOR EACH ROW EXECUTE FUNCTION public.touch_task_management_updated_at();

REVOKE ALL ON TABLE public.projects, public.project_milestones, public.tasks,
  public.task_comments, public.task_activity, public.notification_outbox
  FROM PUBLIC, worksphere_app, worksphere_authn;
GRANT SELECT ON TABLE public.projects TO worksphere_app;
GRANT INSERT (organization_id, name, description, created_by)
  ON TABLE public.projects TO worksphere_app;
GRANT UPDATE (name, description, status, archived_at)
  ON TABLE public.projects TO worksphere_app;

GRANT SELECT ON TABLE public.project_milestones TO worksphere_app;
GRANT INSERT (organization_id, project_id, name, description, due_date, position, created_by)
  ON TABLE public.project_milestones TO worksphere_app;
GRANT UPDATE (name, description, due_date, position, status, archived_at)
  ON TABLE public.project_milestones TO worksphere_app;

GRANT SELECT ON TABLE public.tasks TO worksphere_app;
GRANT INSERT (organization_id, project_id, milestone_id, parent_task_id, title, description,
              status, priority, assignee_user_id, due_date, created_by)
  ON TABLE public.tasks TO worksphere_app;
GRANT UPDATE (milestone_id, parent_task_id, title, description, status, priority,
              assignee_user_id, due_date, archived_at)
  ON TABLE public.tasks TO worksphere_app;

GRANT SELECT ON TABLE public.task_comments TO worksphere_app;
GRANT INSERT (organization_id, project_id, task_id, author_user_id, body)
  ON TABLE public.task_comments TO worksphere_app;
GRANT SELECT ON TABLE public.task_activity TO worksphere_app;
