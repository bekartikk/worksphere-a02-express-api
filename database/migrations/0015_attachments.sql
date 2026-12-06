-- WorkSphere private project/task attachments. Forward-only migration.
-- The migration runner owns the transaction; do not add BEGIN/COMMIT here.

-- Compile the expected parent policy definitions from the established
-- 0004/0006 baseline so preflight can reject extra or altered policies.
CREATE TEMP TABLE organizations (id uuid) ON COMMIT DROP;
CREATE TEMP TABLE users (id uuid) ON COMMIT DROP;
CREATE TEMP TABLE organization_memberships (organization_id uuid, user_id uuid, role public.membership_role) ON COMMIT DROP;
CREATE TEMP TABLE projects (id uuid, organization_id uuid, created_by uuid) ON COMMIT DROP;
CREATE TEMP TABLE tasks (id uuid, organization_id uuid, project_id uuid, created_by uuid, assignee_user_id uuid) ON COMMIT DROP;
ALTER TABLE pg_temp.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.tasks ENABLE ROW LEVEL SECURITY;

CREATE POLICY ws_internal_owner_access ON pg_temp.organizations TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY organizations_member_read ON pg_temp.organizations FOR SELECT TO worksphere_app
  USING (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(id));
CREATE POLICY organizations_admin_update ON pg_temp.organizations FOR UPDATE TO worksphere_app
  USING (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(id))
  WITH CHECK (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(id));

CREATE POLICY ws_internal_owner_access ON pg_temp.users TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY users_self_read ON pg_temp.users FOR SELECT TO worksphere_app
  USING (id = worksphere_auth.current_actor_id());

CREATE POLICY ws_internal_owner_access ON pg_temp.organization_memberships TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY memberships_self_or_member_read ON pg_temp.organization_memberships FOR SELECT TO worksphere_app
  USING (user_id = worksphere_auth.current_actor_id() OR (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)));

CREATE POLICY ws_internal_owner_access ON pg_temp.projects TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY projects_member_read ON pg_temp.projects FOR SELECT TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id));
CREATE POLICY projects_manager_insert ON pg_temp.projects FOR INSERT TO worksphere_app
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND created_by = worksphere_auth.current_actor_id()
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = projects.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)));
CREATE POLICY projects_manager_update ON pg_temp.projects FOR UPDATE TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = projects.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)))
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = projects.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)));

CREATE POLICY ws_internal_owner_access ON pg_temp.tasks TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY tasks_member_read ON pg_temp.tasks FOR SELECT TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id));
CREATE POLICY tasks_manager_insert ON pg_temp.tasks FOR INSERT TO worksphere_app
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND created_by = worksphere_auth.current_actor_id()
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)));
CREATE POLICY tasks_manager_update ON pg_temp.tasks FOR UPDATE TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)))
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)));
CREATE POLICY tasks_assigned_member_update ON pg_temp.tasks FOR UPDATE TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND assignee_user_id = worksphere_auth.current_actor_id()
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role = 'member'::public.membership_role))
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND assignee_user_id = worksphere_auth.current_actor_id()
    AND EXISTS (SELECT 1 FROM public.organization_memberships AS actor_membership
      WHERE actor_membership.organization_id = tasks.organization_id
        AND actor_membership.user_id = worksphere_auth.current_actor_id()
        AND actor_membership.role = 'member'::public.membership_role));

DO $preconditions$
DECLARE
  role_count integer;
  protected_count integer;
  helper_count integer;
BEGIN
  IF current_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'Migration 0015 must run as worksphere_migrator';
  END IF;

  SELECT pg_catalog.count(*) INTO role_count
  FROM pg_catalog.pg_roles AS role
  WHERE role.rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator', 'worksphere_worker')
    AND role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb
    AND NOT role.rolcreaterole AND NOT role.rolbypassrls AND NOT role.rolinherit AND NOT role.rolreplication;
  IF role_count <> 4 THEN
    RAISE EXCEPTION 'Migration 0015 requires the existing isolated WorkSphere runtime, migrator, and worker roles';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members AS membership
    WHERE (
      membership.member IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN
        ('worksphere_app', 'worksphere_authn', 'worksphere_migrator', 'worksphere_worker'))
      OR membership.roleid IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN
        ('worksphere_app', 'worksphere_authn', 'worksphere_migrator', 'worksphere_worker'))
    )
    AND NOT COALESCE(
      membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'neondb_owner')
      AND membership.grantor = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'cloud_admin')
      AND membership.admin_option
      AND NOT membership.inherit_option
      AND NOT membership.set_option
      AND membership.roleid IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN
        ('worksphere_app', 'worksphere_authn', 'worksphere_migrator', 'worksphere_worker')),
      false
    )
  ) THEN
    RAISE EXCEPTION 'Migration 0015 requires WorkSphere roles with no role memberships';
  END IF;

  IF NOT pg_catalog.has_database_privilege('worksphere_migrator', pg_catalog.current_database(), 'CONNECT')
     OR NOT pg_catalog.has_database_privilege('worksphere_migrator', pg_catalog.current_database(), 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_migrator', 'public', 'USAGE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_migrator', 'public', 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_app', 'public', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_app', 'public', 'CREATE')
     OR pg_catalog.has_database_privilege('worksphere_app', pg_catalog.current_database(), 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_auth', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_auth', 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_worker', 'public', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_worker', 'public', 'CREATE')
     OR pg_catalog.has_database_privilege('worksphere_worker', pg_catalog.current_database(), 'CREATE')
      OR NOT pg_catalog.has_table_privilege('worksphere_app', 'public.projects', 'SELECT')
      OR NOT pg_catalog.has_table_privilege('worksphere_app', 'public.tasks', 'SELECT')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace AS namespace
       WHERE namespace.nspname = 'worksphere_auth'
         AND namespace.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')) THEN
    RAISE EXCEPTION 'Migration 0015 requires the established least-privilege schema and database grants';
  END IF;

  SELECT pg_catalog.count(*) INTO protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('organizations', 'users', 'organization_memberships', 'projects', 'tasks')
    AND relation.relkind IN ('r', 'p') AND relation.relrowsecurity AND relation.relforcerowsecurity
    AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  IF protected_count <> 5 THEN
    RAISE EXCEPTION 'Migration 0015 requires the user, organization, membership, project, and task tables to remain migrator-owned with FORCE RLS';
  END IF;

  IF pg_catalog.to_regclass('public.organizations') IS NULL
     OR pg_catalog.to_regclass('public.users') IS NULL
     OR pg_catalog.to_regclass('public.organization_memberships') IS NULL
     OR pg_catalog.to_regclass('public.projects') IS NULL
     OR pg_catalog.to_regclass('public.tasks') IS NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()') IS NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)') IS NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.can_manage_current_organization(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Migration 0015 requires existing organization, resource, and trusted identity relations';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.projects'::regclass AND contype = 'u'
      AND pg_catalog.pg_get_constraintdef(oid) = 'UNIQUE (id, organization_id)')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.tasks'::regclass AND contype = 'u'
      AND pg_catalog.pg_get_constraintdef(oid) = 'UNIQUE (id, organization_id, project_id)')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.organization_memberships'::regclass AND contype = 'u'
      AND pg_catalog.pg_get_constraintdef(oid) = 'UNIQUE (organization_id, user_id)') THEN
    RAISE EXCEPTION 'Migration 0015 requires the exact composite parent keys for tenant-safe foreign keys';
  END IF;

  SELECT pg_catalog.count(*) INTO helper_count
  FROM pg_catalog.pg_proc AS function_record
  JOIN pg_catalog.pg_roles AS owner ON owner.oid = function_record.proowner
  WHERE function_record.oid IN (
      pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()'),
      pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)'))
    AND owner.rolname = 'worksphere_migrator' AND function_record.prosecdef
    AND function_record.proconfig @> ARRAY['search_path=pg_catalog, public', 'row_security=on'];
  IF helper_count <> 2
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.current_actor_id()', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.is_current_member(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Migration 0015 requires hardened session-derived identity and membership helpers';
  END IF;

  IF pg_catalog.to_regclass('public.attachments') IS NOT NULL
     OR pg_catalog.to_regclass('public.attachment_events') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.attachment_actor_allowed(uuid,uuid,uuid,uuid,text)') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.reserve_attachment_upload(uuid,uuid,uuid,text,text,text)') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.mark_attachment_available(uuid,bigint,text,bytea,boolean)') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.mark_attachment_failed(uuid,boolean,text)') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.soft_delete_attachment(uuid)') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_auth.get_attachment_storage_key(uuid)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.claim_attachment_cleanup(integer,integer)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.complete_attachment_cleanup(uuid,uuid)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.retry_attachment_cleanup(uuid,uuid,text)') IS NOT NULL
      OR pg_catalog.to_regprocedure('public.prevent_attachment_event_mutation()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_type AS type_record
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = type_record.typnamespace
       WHERE namespace.nspname = 'public' AND type_record.typname LIKE 'attachment%') THEN
    RAISE EXCEPTION 'Migration 0015 found a conflicting attachment object; refusing to adopt or overwrite it';
  END IF;

  IF EXISTS (
    WITH expected_targets(target_table) AS (
      VALUES ('organizations'), ('users'), ('organization_memberships'), ('projects'), ('tasks')
    ),
    expected AS (
      SELECT target.target_table, policy.policyname, policy.permissive, policy.roles,
             policy.cmd, policy.qual, policy.with_check
      FROM expected_targets AS target
      JOIN pg_catalog.pg_policies AS policy ON policy.tablename = target.target_table
      WHERE policy.schemaname = (SELECT namespace.nspname FROM pg_catalog.pg_namespace AS namespace
        WHERE namespace.oid = pg_catalog.pg_my_temp_schema())
    ),
    actual AS (
      SELECT policy.tablename AS target_table, policy.policyname, policy.permissive,
             policy.roles, policy.cmd, policy.qual, policy.with_check
      FROM pg_catalog.pg_policies AS policy JOIN expected_targets AS target
        ON target.target_table = policy.tablename
      WHERE policy.schemaname = 'public'
    )
    SELECT 1 FROM expected FULL OUTER JOIN actual
      ON actual.target_table = expected.target_table AND actual.policyname = expected.policyname
    WHERE expected.policyname IS NULL OR actual.policyname IS NULL
       OR expected.permissive IS DISTINCT FROM actual.permissive
       OR expected.roles IS DISTINCT FROM actual.roles
       OR expected.cmd IS DISTINCT FROM actual.cmd
       OR expected.qual IS DISTINCT FROM actual.qual
       OR expected.with_check IS DISTINCT FROM actual.with_check
  ) THEN
    RAISE EXCEPTION 'Migration 0015 rejects altered or unexpected policies and requires exact migration 0004/0006 parent-table RLS policies';
  END IF;

END
$preconditions$;

CREATE TABLE public.attachments (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid,
  uploaded_by_user_id uuid NOT NULL,
  storage_key varchar(64) NOT NULL UNIQUE CHECK (storage_key ~ '^[0-9a-f]{64}$'),
  display_filename varchar(255) NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(display_filename)) BETWEEN 1 AND 255
    AND display_filename !~ '[[:cntrl:]/]'
    AND pg_catalog.strpos(display_filename, pg_catalog.chr(92)) = 0
    AND display_filename NOT IN ('.', '..')
  ),
  media_type text CHECK (media_type IS NULL OR media_type IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')),
  byte_size bigint CHECK (byte_size IS NULL OR byte_size BETWEEN 1 AND 26214400),
  reserved_bytes bigint NOT NULL DEFAULT 26214400 CHECK (reserved_bytes BETWEEN 0 AND 26214400),
  sha256 bytea CHECK (sha256 IS NULL OR pg_catalog.octet_length(sha256) = 32),
  lifecycle_state text NOT NULL DEFAULT 'pending'
    CHECK (lifecycle_state IN ('pending', 'available', 'failed', 'rejected', 'deleted')),
  idempotency_key varchar(128) NOT NULL CHECK (
    idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'
  ),
  CONSTRAINT attachments_idempotency_unique UNIQUE (organization_id, uploaded_by_user_id, idempotency_key),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  pending_expires_at timestamptz NOT NULL DEFAULT (pg_catalog.statement_timestamp() + INTERVAL '24 hours'),
  scan_completed_at timestamptz,
  cleanup_attempt_count smallint NOT NULL DEFAULT 0 CHECK (cleanup_attempt_count BETWEEN 0 AND 10),
  cleanup_available_at timestamptz,
  cleanup_claim_token uuid,
  cleanup_claimed_until timestamptz,
  cleanup_last_error_code varchar(64) CHECK (cleanup_last_error_code IS NULL OR cleanup_last_error_code ~ '^[A-Z0-9_]{1,64}$'),
  cleanup_exhausted boolean NOT NULL DEFAULT false,
  storage_deleted_at timestamptz,
  CONSTRAINT attachments_project_fk FOREIGN KEY (project_id, organization_id)
    REFERENCES public.projects(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT attachments_task_fk FOREIGN KEY (task_id, organization_id, project_id)
    REFERENCES public.tasks(id, organization_id, project_id) ON DELETE RESTRICT,
  CONSTRAINT attachments_organization_fk FOREIGN KEY (organization_id)
    REFERENCES public.organizations(id) ON DELETE RESTRICT,
  CONSTRAINT attachments_uploader_fk FOREIGN KEY (uploaded_by_user_id)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT attachments_id_organization_project_unique UNIQUE (id, organization_id, project_id),
  CONSTRAINT attachments_lifecycle_state_ck CHECK (
    (lifecycle_state = 'pending' AND byte_size IS NULL AND reserved_bytes = 26214400
      AND scan_completed_at IS NULL AND storage_deleted_at IS NULL)
    OR (lifecycle_state = 'available' AND byte_size BETWEEN 1 AND 26214400
      AND reserved_bytes = 0 AND sha256 IS NOT NULL AND media_type IS NOT NULL
      AND scan_completed_at IS NOT NULL AND storage_deleted_at IS NULL)
    OR (lifecycle_state IN ('failed', 'rejected') AND reserved_bytes BETWEEN 0 AND 26214400)
    OR (lifecycle_state = 'deleted' AND byte_size BETWEEN 1 AND 26214400
      AND reserved_bytes = 0 AND storage_deleted_at IS NULL)
  ),
  CONSTRAINT attachments_cleanup_lease_ck CHECK (
    (cleanup_claim_token IS NULL) = (cleanup_claimed_until IS NULL)
  )
);
CREATE INDEX attachments_project_list_idx
  ON public.attachments(organization_id, project_id, created_at DESC, id DESC);
CREATE INDEX attachments_task_list_idx
  ON public.attachments(organization_id, task_id, created_at DESC, id DESC) WHERE task_id IS NOT NULL;
CREATE INDEX attachments_cleanup_ready_idx
  ON public.attachments(cleanup_available_at, pending_expires_at, id)
  WHERE storage_deleted_at IS NULL AND NOT cleanup_exhausted;
ALTER TABLE public.attachments OWNER TO worksphere_migrator;
ALTER TABLE public.attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachments FORCE ROW LEVEL SECURITY;

CREATE TABLE public.attachment_events (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  attachment_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_user_id uuid,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'worker')),
  event_type text NOT NULL CHECK (event_type IN (
    'reserved', 'available', 'upload_failed', 'upload_rejected', 'deleted',
    'cleanup_succeeded', 'cleanup_retry', 'cleanup_exhausted'
  )),
  event_data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(event_data) = 'object'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  CONSTRAINT attachment_events_attachment_fk FOREIGN KEY (attachment_id, organization_id, project_id)
    REFERENCES public.attachments(id, organization_id, project_id) ON DELETE RESTRICT,
  CONSTRAINT attachment_events_actor_fk FOREIGN KEY (actor_user_id)
    REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT attachment_events_actor_kind_ck CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'worker' AND actor_user_id IS NULL)
  )
);
CREATE INDEX attachment_events_attachment_created_idx
  ON public.attachment_events(organization_id, attachment_id, created_at DESC, id DESC);
ALTER TABLE public.attachment_events OWNER TO worksphere_migrator;
ALTER TABLE public.attachment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_events FORCE ROW LEVEL SECURITY;

CREATE POLICY ws_internal_owner_access ON public.attachments TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY attachments_member_read ON public.attachments FOR SELECT TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)
    AND EXISTS (SELECT 1 FROM public.projects AS project
      WHERE project.id = attachments.project_id AND project.organization_id = attachments.organization_id)
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM public.tasks AS task
      WHERE task.id = attachments.task_id AND task.organization_id = attachments.organization_id
        AND task.project_id = attachments.project_id)));
CREATE POLICY ws_internal_owner_access ON public.attachment_events TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY attachment_events_member_read ON public.attachment_events FOR SELECT TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)
    AND EXISTS (SELECT 1 FROM public.attachments AS attachment
      WHERE attachment.id = attachment_events.attachment_id
        AND attachment.organization_id = attachment_events.organization_id
        AND attachment.project_id = attachment_events.project_id));

CREATE FUNCTION worksphere_auth.attachment_actor_allowed(
  requested_actor_id uuid,
  requested_organization_id uuid,
  requested_project_id uuid,
  requested_task_id uuid,
  requested_action text
)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_role text;
  project_archived timestamptz;
  task_assignee uuid;
  task_archived timestamptz;
BEGIN
  IF requested_actor_id IS NULL OR requested_action IS NULL
     OR requested_action NOT IN ('read', 'upload', 'delete')
     OR requested_organization_id IS DISTINCT FROM
       NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
     OR NOT worksphere_auth.is_current_member(requested_organization_id) THEN
    RETURN false;
  END IF;
  SELECT membership.role::text INTO actor_role
  FROM public.organization_memberships AS membership
  WHERE membership.organization_id = requested_organization_id
    AND membership.user_id = requested_actor_id;
  IF actor_role IS NULL THEN RETURN false; END IF;
  SELECT project.archived_at INTO project_archived
  FROM public.projects AS project
  WHERE project.id = requested_project_id AND project.organization_id = requested_organization_id;
  IF NOT FOUND THEN RETURN false; END IF;
  IF requested_task_id IS NOT NULL THEN
    SELECT task.assignee_user_id, task.archived_at INTO task_assignee, task_archived
    FROM public.tasks AS task
    WHERE task.id = requested_task_id AND task.organization_id = requested_organization_id
      AND task.project_id = requested_project_id;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  IF requested_action = 'read' THEN RETURN true; END IF;
  IF project_archived IS NOT NULL OR (requested_task_id IS NOT NULL AND task_archived IS NOT NULL) THEN
    RETURN false;
  END IF;
  IF actor_role IN ('owner', 'admin', 'manager') THEN RETURN true; END IF;
  RETURN actor_role = 'member' AND requested_task_id IS NOT NULL
    AND task_assignee = requested_actor_id AND requested_action IN ('upload', 'delete');
END
$function$;

CREATE FUNCTION worksphere_auth.reserve_attachment_upload(
  requested_organization_id uuid,
  requested_project_id uuid,
  requested_task_id uuid,
  requested_storage_key text,
  requested_display_filename text,
  requested_idempotency_key text
)
RETURNS TABLE(attachment_id uuid, storage_key text, lifecycle_state text, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid := worksphere_auth.current_actor_id();
  existing public.attachments%ROWTYPE;
  used_bytes numeric;
BEGIN
  IF actor_id IS NULL OR requested_storage_key IS NULL OR requested_storage_key !~ '^[0-9a-f]{64}$'
     OR requested_display_filename IS NULL OR pg_catalog.length(pg_catalog.btrim(requested_display_filename)) NOT BETWEEN 1 AND 255
     OR requested_display_filename ~ '[[:cntrl:]/]'
     OR pg_catalog.strpos(requested_display_filename, pg_catalog.chr(92)) <> 0
     OR requested_display_filename IN ('.', '..')
     OR requested_idempotency_key IS NULL OR requested_idempotency_key !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR requested_organization_id IS DISTINCT FROM
       NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
     OR NOT worksphere_auth.attachment_actor_allowed(actor_id, requested_organization_id,
       requested_project_id, requested_task_id, 'upload') THEN
    RAISE EXCEPTION 'Attachment upload is not authorized or valid' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.organizations AS organization
  WHERE organization.id = requested_organization_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Resource not found' USING ERRCODE = 'P0002'; END IF;

  SELECT attachment.* INTO existing FROM public.attachments AS attachment
  WHERE attachment.organization_id = requested_organization_id
    AND attachment.uploaded_by_user_id = actor_id
    AND attachment.idempotency_key = requested_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF existing.project_id IS DISTINCT FROM requested_project_id
       OR existing.task_id IS DISTINCT FROM requested_task_id
       OR existing.display_filename IS DISTINCT FROM requested_display_filename
       OR existing.lifecycle_state NOT IN ('pending', 'available') THEN
      RAISE EXCEPTION 'Idempotency key conflicts with an earlier upload' USING ERRCODE = '23505';
    END IF;
    RETURN QUERY SELECT existing.id, existing.storage_key::text, existing.lifecycle_state, true;
    RETURN;
  END IF;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN attachment.reserved_bytes > 0
    THEN attachment.reserved_bytes ELSE attachment.byte_size END), 0)
  INTO used_bytes
  FROM public.attachments AS attachment
  WHERE attachment.organization_id = requested_organization_id
    AND attachment.storage_deleted_at IS NULL;
  IF used_bytes + 26214400 > 1073741824 THEN
    RAISE EXCEPTION 'Organization attachment quota exceeded' USING ERRCODE = '54000';
  END IF;

  INSERT INTO public.attachments AS inserted (
    organization_id, project_id, task_id, uploaded_by_user_id, storage_key,
    display_filename, idempotency_key
  ) VALUES (
    requested_organization_id, requested_project_id, requested_task_id, actor_id,
    requested_storage_key, requested_display_filename, requested_idempotency_key
  ) RETURNING inserted.id, inserted.storage_key, inserted.lifecycle_state
    INTO attachment_id, storage_key, lifecycle_state;
  replayed := false;
  INSERT INTO public.attachment_events (
    attachment_id, organization_id, project_id, actor_user_id, actor_kind, event_type, event_data
  ) VALUES (attachment_id, requested_organization_id, requested_project_id, actor_id, 'user', 'reserved', '{}'::jsonb);
  RETURN NEXT;
END
$function$;

CREATE FUNCTION worksphere_auth.mark_attachment_available(
  requested_attachment_id uuid,
  requested_byte_size bigint,
  requested_media_type text,
  requested_sha256 bytea,
  requested_scan_passed boolean
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid := worksphere_auth.current_actor_id();
  attachment public.attachments%ROWTYPE;
  used_bytes numeric;
  target_organization_id uuid;
BEGIN
  SELECT candidate.organization_id INTO target_organization_id
  FROM public.attachments AS candidate WHERE candidate.id = requested_attachment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Attachment upload is unavailable' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM public.organizations AS organization
  WHERE organization.id = target_organization_id FOR UPDATE;
  SELECT * INTO attachment FROM public.attachments AS candidate
  WHERE candidate.id = requested_attachment_id FOR UPDATE;
  IF NOT FOUND OR actor_id IS NULL OR attachment.lifecycle_state <> 'pending'
     OR attachment.uploaded_by_user_id <> actor_id
     OR attachment.pending_expires_at <= pg_catalog.statement_timestamp()
     OR attachment.cleanup_claim_token IS NOT NULL
     OR NOT worksphere_auth.attachment_actor_allowed(actor_id, attachment.organization_id,
       attachment.project_id, attachment.task_id, 'upload') THEN
    RAISE EXCEPTION 'Attachment upload is unavailable' USING ERRCODE = '42501';
  END IF;
  IF requested_scan_passed IS DISTINCT FROM true
     OR requested_byte_size NOT BETWEEN 1 AND 26214400
     OR requested_media_type IS NULL
     OR requested_media_type NOT IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')
     OR requested_sha256 IS NULL OR pg_catalog.octet_length(requested_sha256) <> 32 THEN
    RAISE EXCEPTION 'Attachment validation or scanning did not pass' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN other.reserved_bytes > 0
    THEN other.reserved_bytes ELSE other.byte_size END), 0)
  INTO used_bytes
  FROM public.attachments AS other
  WHERE other.organization_id = attachment.organization_id
    AND other.id <> attachment.id AND other.storage_deleted_at IS NULL;
  IF used_bytes + requested_byte_size > 1073741824 THEN
    RAISE EXCEPTION 'Organization attachment quota exceeded' USING ERRCODE = '54000';
  END IF;

  UPDATE public.attachments SET lifecycle_state = 'available', byte_size = requested_byte_size,
    reserved_bytes = 0, media_type = requested_media_type, sha256 = requested_sha256,
    scan_completed_at = pg_catalog.statement_timestamp(), updated_at = pg_catalog.statement_timestamp()
  WHERE id = attachment.id;
  INSERT INTO public.attachment_events (
    attachment_id, organization_id, project_id, actor_user_id, actor_kind, event_type, event_data
  ) VALUES (attachment.id, attachment.organization_id, attachment.project_id, actor_id, 'user', 'available',
    pg_catalog.jsonb_build_object('byteSize', requested_byte_size, 'mediaType', requested_media_type));
  RETURN true;
END
$function$;

CREATE FUNCTION worksphere_auth.mark_attachment_failed(
  requested_attachment_id uuid,
  requested_rejected boolean,
  requested_error_code text
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid := worksphere_auth.current_actor_id();
  attachment public.attachments%ROWTYPE;
  next_state text;
BEGIN
  IF requested_error_code IS NULL OR requested_error_code !~ '^[A-Z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'Attachment error code is invalid' USING ERRCODE = '22023';
  END IF;
  IF requested_rejected IS NULL THEN
    RAISE EXCEPTION 'Attachment failure state is invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO attachment FROM public.attachments AS candidate
  WHERE candidate.id = requested_attachment_id FOR UPDATE;
  IF NOT FOUND OR actor_id IS NULL OR attachment.lifecycle_state <> 'pending'
     OR attachment.uploaded_by_user_id <> actor_id
     OR attachment.pending_expires_at <= pg_catalog.statement_timestamp()
     OR attachment.cleanup_claim_token IS NOT NULL
     OR NOT worksphere_auth.attachment_actor_allowed(actor_id, attachment.organization_id,
       attachment.project_id, attachment.task_id, 'upload') THEN
    RAISE EXCEPTION 'Attachment upload is unavailable' USING ERRCODE = '42501';
  END IF;
  next_state := CASE WHEN requested_rejected THEN 'rejected' ELSE 'failed' END;
  UPDATE public.attachments SET lifecycle_state = next_state,
    cleanup_available_at = pg_catalog.statement_timestamp(), cleanup_last_error_code = requested_error_code,
    updated_at = pg_catalog.statement_timestamp()
  WHERE id = attachment.id;
  INSERT INTO public.attachment_events (
    attachment_id, organization_id, project_id, actor_user_id, actor_kind, event_type, event_data
  ) VALUES (attachment.id, attachment.organization_id, attachment.project_id, actor_id, 'user',
    CASE WHEN requested_rejected THEN 'upload_rejected' ELSE 'upload_failed' END,
    pg_catalog.jsonb_build_object('errorCode', requested_error_code));
  RETURN true;
END
$function$;

CREATE FUNCTION worksphere_auth.soft_delete_attachment(requested_attachment_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid := worksphere_auth.current_actor_id();
  attachment public.attachments%ROWTYPE;
BEGIN
  SELECT * INTO attachment FROM public.attachments AS candidate
  WHERE candidate.id = requested_attachment_id FOR UPDATE;
  IF NOT FOUND OR actor_id IS NULL OR attachment.lifecycle_state <> 'available'
     OR NOT worksphere_auth.attachment_actor_allowed(actor_id, attachment.organization_id,
       attachment.project_id, attachment.task_id, 'delete')
     OR NOT (attachment.uploaded_by_user_id = actor_id OR EXISTS (
       SELECT 1 FROM public.organization_memberships AS membership
       WHERE membership.organization_id = attachment.organization_id
         AND membership.user_id = actor_id
         AND membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role))) THEN
    RAISE EXCEPTION 'Attachment not found or deletion is not authorized' USING ERRCODE = '42501';
  END IF;
  UPDATE public.attachments SET lifecycle_state = 'deleted',
    cleanup_available_at = pg_catalog.statement_timestamp(), updated_at = pg_catalog.statement_timestamp()
  WHERE id = attachment.id;
  INSERT INTO public.attachment_events (
    attachment_id, organization_id, project_id, actor_user_id, actor_kind, event_type, event_data
  ) VALUES (attachment.id, attachment.organization_id, attachment.project_id, actor_id, 'user', 'deleted', '{}'::jsonb);
  RETURN true;
END
$function$;

CREATE FUNCTION worksphere_auth.get_attachment_storage_key(requested_attachment_id uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid := worksphere_auth.current_actor_id();
  attachment public.attachments%ROWTYPE;
BEGIN
  SELECT * INTO attachment FROM public.attachments AS candidate
  WHERE candidate.id = requested_attachment_id AND candidate.lifecycle_state = 'available';
  IF NOT FOUND OR actor_id IS NULL OR NOT worksphere_auth.attachment_actor_allowed(
       actor_id, attachment.organization_id, attachment.project_id, attachment.task_id, 'read') THEN
    RAISE EXCEPTION 'Resource not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN attachment.storage_key;
END
$function$;

CREATE FUNCTION public.claim_attachment_cleanup(requested_limit integer, requested_lease_seconds integer)
RETURNS TABLE(attachment_id uuid, storage_key text, claim_token uuid, lifecycle_state text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  IF requested_limit IS NULL OR requested_lease_seconds IS NULL
     OR requested_limit NOT BETWEEN 1 AND 100 OR requested_lease_seconds NOT BETWEEN 30 AND 3600 THEN
    RAISE EXCEPTION 'Attachment cleanup claim bounds are invalid' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH candidates AS (
    SELECT attachment.id FROM public.attachments AS attachment
    WHERE attachment.storage_deleted_at IS NULL AND NOT attachment.cleanup_exhausted
      AND attachment.cleanup_attempt_count < 10
      AND (attachment.cleanup_claimed_until IS NULL OR attachment.cleanup_claimed_until <= pg_catalog.statement_timestamp())
      AND ((attachment.lifecycle_state = 'pending' AND attachment.pending_expires_at <= pg_catalog.statement_timestamp())
        OR (attachment.lifecycle_state IN ('failed', 'rejected', 'deleted')
          AND attachment.cleanup_available_at <= pg_catalog.statement_timestamp()))
    ORDER BY COALESCE(attachment.cleanup_available_at, attachment.pending_expires_at), attachment.id
    LIMIT requested_limit FOR UPDATE SKIP LOCKED
  )
  UPDATE public.attachments AS attachment
  SET cleanup_claim_token = public.gen_random_uuid(),
      cleanup_claimed_until = pg_catalog.statement_timestamp() + pg_catalog.make_interval(secs => requested_lease_seconds),
      cleanup_attempt_count = attachment.cleanup_attempt_count + 1,
      updated_at = pg_catalog.statement_timestamp()
  FROM candidates WHERE attachment.id = candidates.id
  RETURNING attachment.id, attachment.storage_key::text, attachment.cleanup_claim_token, attachment.lifecycle_state;
END
$function$;

CREATE FUNCTION public.complete_attachment_cleanup(requested_attachment_id uuid, requested_claim_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
DECLARE
  attachment public.attachments%ROWTYPE;
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO attachment FROM public.attachments AS candidate
  WHERE candidate.id = requested_attachment_id AND candidate.cleanup_claim_token = requested_claim_token
    AND candidate.storage_deleted_at IS NULL
    AND candidate.lifecycle_state IN ('pending', 'failed', 'rejected', 'deleted') FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.attachments SET lifecycle_state = CASE WHEN lifecycle_state = 'pending' THEN 'failed' ELSE lifecycle_state END,
    reserved_bytes = 0, storage_deleted_at = pg_catalog.statement_timestamp(), cleanup_available_at = NULL,
    cleanup_claim_token = NULL, cleanup_claimed_until = NULL, cleanup_last_error_code = NULL,
    updated_at = pg_catalog.statement_timestamp()
  WHERE id = attachment.id;
  INSERT INTO public.attachment_events (
    attachment_id, organization_id, project_id, actor_user_id, actor_kind, event_type, event_data
  ) VALUES (attachment.id, attachment.organization_id, attachment.project_id, NULL, 'worker', 'cleanup_succeeded',
    pg_catalog.jsonb_build_object('previousState', attachment.lifecycle_state,
      'attempt', attachment.cleanup_attempt_count));
  RETURN true;
END
$function$;

CREATE FUNCTION public.retry_attachment_cleanup(
  requested_attachment_id uuid,
  requested_claim_token uuid,
  requested_error_code text
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
DECLARE
  attachment public.attachments%ROWTYPE;
  exhausted boolean;
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  IF requested_error_code IS NULL OR requested_error_code !~ '^[A-Z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'Attachment cleanup error code is invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO attachment FROM public.attachments AS candidate
  WHERE candidate.id = requested_attachment_id AND candidate.cleanup_claim_token = requested_claim_token
    AND candidate.storage_deleted_at IS NULL
    AND candidate.lifecycle_state IN ('pending', 'failed', 'rejected', 'deleted') FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  exhausted := attachment.cleanup_attempt_count >= 10;
  UPDATE public.attachments SET cleanup_claim_token = NULL, cleanup_claimed_until = NULL,
    cleanup_last_error_code = requested_error_code, cleanup_exhausted = exhausted,
    cleanup_available_at = CASE WHEN exhausted THEN NULL ELSE pg_catalog.statement_timestamp() + INTERVAL '6 hours' END,
    updated_at = pg_catalog.statement_timestamp()
  WHERE id = attachment.id;
  INSERT INTO public.attachment_events (
    attachment_id, organization_id, project_id, actor_user_id, actor_kind, event_type, event_data
  ) VALUES (attachment.id, attachment.organization_id, attachment.project_id, NULL, 'worker',
    CASE WHEN exhausted THEN 'cleanup_exhausted' ELSE 'cleanup_retry' END,
    pg_catalog.jsonb_build_object('errorCode', requested_error_code, 'attempt', attachment.cleanup_attempt_count));
  RETURN true;
END
$function$;

CREATE FUNCTION public.prevent_attachment_event_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
BEGIN
  RAISE EXCEPTION 'Attachment events are append-only' USING ERRCODE = '55000';
END
$function$;

ALTER FUNCTION worksphere_auth.attachment_actor_allowed(uuid,uuid,uuid,uuid,text) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.reserve_attachment_upload(uuid,uuid,uuid,text,text,text) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.mark_attachment_available(uuid,bigint,text,bytea,boolean) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.mark_attachment_failed(uuid,boolean,text) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.soft_delete_attachment(uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.get_attachment_storage_key(uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION public.claim_attachment_cleanup(integer,integer) OWNER TO worksphere_migrator;
ALTER FUNCTION public.complete_attachment_cleanup(uuid,uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION public.retry_attachment_cleanup(uuid,uuid,text) OWNER TO worksphere_migrator;
ALTER FUNCTION public.prevent_attachment_event_mutation() OWNER TO worksphere_migrator;

REVOKE ALL ON TABLE public.attachments, public.attachment_events FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker;
GRANT SELECT (id, organization_id, project_id, task_id, uploaded_by_user_id, display_filename,
  media_type, byte_size, sha256, lifecycle_state, created_at, updated_at, scan_completed_at, storage_deleted_at)
  ON TABLE public.attachments TO worksphere_app;
GRANT SELECT (id, attachment_id, organization_id, project_id, actor_user_id, actor_kind,
  event_type, event_data, created_at) ON TABLE public.attachment_events TO worksphere_app;

REVOKE ALL ON FUNCTION worksphere_auth.attachment_actor_allowed(uuid,uuid,uuid,uuid,text),
  worksphere_auth.reserve_attachment_upload(uuid,uuid,uuid,text,text,text),
  worksphere_auth.mark_attachment_available(uuid,bigint,text,bytea,boolean),
  worksphere_auth.mark_attachment_failed(uuid,boolean,text),
  worksphere_auth.soft_delete_attachment(uuid),
  worksphere_auth.get_attachment_storage_key(uuid),
  public.claim_attachment_cleanup(integer,integer),
  public.complete_attachment_cleanup(uuid,uuid),
  public.retry_attachment_cleanup(uuid,uuid,text),
  public.prevent_attachment_event_mutation()
  FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker;
GRANT EXECUTE ON FUNCTION worksphere_auth.reserve_attachment_upload(uuid,uuid,uuid,text,text,text),
  worksphere_auth.mark_attachment_available(uuid,bigint,text,bytea,boolean),
  worksphere_auth.mark_attachment_failed(uuid,boolean,text),
  worksphere_auth.soft_delete_attachment(uuid),
  worksphere_auth.get_attachment_storage_key(uuid) TO worksphere_app;
GRANT EXECUTE ON FUNCTION public.claim_attachment_cleanup(integer,integer),
  public.complete_attachment_cleanup(uuid,uuid),
  public.retry_attachment_cleanup(uuid,uuid,text) TO worksphere_worker;

DO $grant_verification$
BEGIN
  IF pg_catalog.has_table_privilege('worksphere_app', 'public.attachments', 'INSERT')
     OR pg_catalog.has_table_privilege('worksphere_app', 'public.attachments', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_app', 'public.attachments', 'DELETE')
     OR pg_catalog.has_any_column_privilege('worksphere_app', 'public.attachments', 'INSERT')
     OR pg_catalog.has_any_column_privilege('worksphere_app', 'public.attachments', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_app', 'public.attachment_events', 'DELETE')
     OR pg_catalog.has_any_column_privilege('worksphere_app', 'public.attachment_events', 'INSERT')
     OR pg_catalog.has_any_column_privilege('worksphere_app', 'public.attachment_events', 'UPDATE')
     OR pg_catalog.has_column_privilege('worksphere_app', 'public.attachments', 'storage_key', 'SELECT')
     OR pg_catalog.has_any_column_privilege('worksphere_authn', 'public.attachments', 'SELECT')
     OR pg_catalog.has_any_column_privilege('worksphere_authn', 'public.attachment_events', 'SELECT')
     OR pg_catalog.has_any_column_privilege('worksphere_worker', 'public.attachments', 'SELECT')
     OR pg_catalog.has_any_column_privilege('worksphere_worker', 'public.attachment_events', 'SELECT') THEN
    RAISE EXCEPTION 'Migration 0015 requires attachment table access to remain least-privilege';
  END IF;
  IF NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.reserve_attachment_upload(uuid,uuid,uuid,text,text,text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.mark_attachment_available(uuid,bigint,text,bytea,boolean)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_worker', 'public.claim_attachment_cleanup(integer,integer)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_worker', 'public.complete_attachment_cleanup(uuid,uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_worker', 'public.retry_attachment_cleanup(uuid,uuid,text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_app', 'public.claim_attachment_cleanup(integer,integer)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_app', 'public.complete_attachment_cleanup(uuid,uuid)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_app', 'public.retry_attachment_cleanup(uuid,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Migration 0015 requires attachment transition and cleanup functions to have separate execute grants';
  END IF;
END
$grant_verification$;

CREATE TRIGGER attachment_events_append_only
  BEFORE UPDATE OR DELETE ON public.attachment_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_attachment_event_mutation();
