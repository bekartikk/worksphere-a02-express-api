-- WorkSphere invitation and team foundation.
-- Forward-only; migrations 0001-0006 are immutable prerequisites.
-- The migration runner owns this transaction.

-- Recreate the exact 0004 identity-policy baseline in transaction-scoped
-- temporary relations so preflight can reject altered or unexpected policies.
CREATE TEMP TABLE organizations (id uuid) ON COMMIT DROP;
CREATE TEMP TABLE users (id uuid) ON COMMIT DROP;
CREATE TEMP TABLE organization_memberships (organization_id uuid, user_id uuid) ON COMMIT DROP;
ALTER TABLE pg_temp.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE pg_temp.organization_memberships ENABLE ROW LEVEL SECURITY;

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

DO $preconditions$
DECLARE
  role_count integer;
  protected_count integer;
  helper_count integer;
BEGIN
  IF current_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'Migration 0007 must run as worksphere_migrator';
  END IF;

  SELECT pg_catalog.count(*) INTO role_count
  FROM pg_catalog.pg_roles AS role
  WHERE role.rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator')
    AND role.rolcanlogin
    AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
    AND NOT role.rolbypassrls AND NOT role.rolinherit AND NOT role.rolreplication;
  IF role_count <> 3 THEN
    RAISE EXCEPTION 'Migration 0007 requires the existing restricted WorkSphere roles';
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
    RAISE EXCEPTION 'Migration 0007 requires isolated WorkSphere roles with no role memberships';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace AS namespace
    WHERE namespace.nspname = 'worksphere_auth'
      AND namespace.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')
  ) OR NOT pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_auth', 'USAGE')
    OR pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_auth', 'CREATE')
    OR NOT pg_catalog.has_schema_privilege('worksphere_app', 'public', 'USAGE')
    OR pg_catalog.has_schema_privilege('worksphere_app', 'public', 'CREATE')
    OR pg_catalog.has_database_privilege('worksphere_app', pg_catalog.current_database(), 'CREATE')
    OR NOT pg_catalog.has_schema_privilege('worksphere_migrator', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Migration 0007 requires the existing least-privilege schemas and grants';
  END IF;

  SELECT pg_catalog.count(*) INTO protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('organizations', 'users', 'organization_memberships', 'user_sessions')
    AND relation.relkind IN ('r', 'p') AND relation.relrowsecurity AND relation.relforcerowsecurity
    AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  IF protected_count <> 4 THEN
    RAISE EXCEPTION 'Migration 0007 requires the four identity/session tables to remain owned and FORCE RLS protected';
  END IF;

  IF pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.can_manage_current_organization(uuid)') IS NULL OR
     pg_catalog.to_regprocedure('public.touch_task_management_updated_at()') IS NULL OR
     pg_catalog.to_regclass('public.organization_memberships') IS NULL THEN
    RAISE EXCEPTION 'Migration 0007 requires the existing session, tenant, and task-management helpers';
  END IF;

  SELECT pg_catalog.count(*) INTO helper_count
  FROM pg_catalog.pg_proc AS function_record
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = function_record.pronamespace
  JOIN pg_catalog.pg_roles AS owner ON owner.oid = function_record.proowner
  WHERE namespace.nspname = 'worksphere_auth'
    AND function_record.oid IN (
      pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()'),
      pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)'),
      pg_catalog.to_regprocedure('worksphere_auth.can_manage_current_organization(uuid)')
    )
    AND owner.rolname = 'worksphere_migrator'
    AND function_record.prosecdef
    AND function_record.proconfig @> ARRAY['search_path=pg_catalog, public', 'row_security=on'];
  IF helper_count <> 3 OR
     NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.current_actor_id()', 'EXECUTE') OR
     NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.is_current_member(uuid)', 'EXECUTE') OR
     NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.can_manage_current_organization(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Migration 0007 requires the protected migration-owned session and membership helper functions';
  END IF;

  IF pg_catalog.to_regclass('public.organization_invitations') IS NOT NULL OR
     pg_catalog.to_regclass('public.teams') IS NOT NULL OR
     pg_catalog.to_regclass('public.team_memberships') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.can_manage_organization_teams(uuid)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.can_manage_organization_invitations(uuid,public.membership_role)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.list_manageable_organization_members(uuid)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.accept_organization_invitation(bytea)') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0007 found an existing invitation or team artifact; refusing to adopt it';
  END IF;

  IF EXISTS (
    WITH expected_targets(target_table) AS (
      VALUES ('organizations'), ('users'), ('organization_memberships')
    ),
    expected AS (
      SELECT target.target_table, policy.policyname, policy.permissive, policy.roles,
             policy.cmd, policy.qual, policy.with_check
      FROM expected_targets AS target
      JOIN pg_catalog.pg_policies AS policy ON policy.tablename = target.target_table
      WHERE policy.schemaname = (
        SELECT namespace.nspname FROM pg_catalog.pg_namespace AS namespace
        WHERE namespace.oid = pg_catalog.pg_my_temp_schema()
      )
    ),
    actual AS (
      SELECT policy.tablename AS target_table, policy.policyname, policy.permissive,
             policy.roles, policy.cmd, policy.qual, policy.with_check
      FROM pg_catalog.pg_policies AS policy
      JOIN expected_targets AS target ON target.target_table = policy.tablename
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
    RAISE EXCEPTION 'Migration 0007 requires exact migration 0004 identity RLS policies and no unexpected policies';
  END IF;
END
$preconditions$;

CREATE TABLE public.organization_invitations (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  email varchar(320) NOT NULL,
  invited_role public.membership_role NOT NULL,
  token_digest bytea NOT NULL,
  invited_by_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by_user_id uuid REFERENCES public.users(id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  revoked_by_user_id uuid REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT organization_invitations_email_normalized CHECK (email = pg_catalog.lower(pg_catalog.btrim(email))),
  CONSTRAINT organization_invitations_token_digest_length CHECK (pg_catalog.octet_length(token_digest) = 32),
  CONSTRAINT organization_invitations_expiry_window CHECK (
    expires_at > created_at AND expires_at <= created_at + INTERVAL '30 days'
  ),
  CONSTRAINT organization_invitations_status_audit CHECK (
    (accepted_at IS NULL) = (accepted_by_user_id IS NULL)
    AND (revoked_at IS NULL) = (revoked_by_user_id IS NULL)
    AND NOT (accepted_at IS NOT NULL AND revoked_at IS NOT NULL)
  )
);
CREATE UNIQUE INDEX organization_invitations_token_digest_uq
  ON public.organization_invitations(token_digest);
CREATE UNIQUE INDEX organization_invitations_one_pending_email_uq
  ON public.organization_invitations(organization_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX organization_invitations_org_created_idx
  ON public.organization_invitations(organization_id, created_at DESC, id);

CREATE TABLE public.teams (
  id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  name varchar(120) NOT NULL CHECK (name = pg_catalog.btrim(name) AND pg_catalog.length(name) BETWEEN 1 AND 120),
  description text,
  created_by_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  CONSTRAINT teams_org_id_id_uq UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX teams_org_name_lower_uq
  ON public.teams(organization_id, pg_catalog.lower(name));

CREATE TABLE public.team_memberships (
  organization_id uuid NOT NULL,
  team_id uuid NOT NULL,
  user_id uuid NOT NULL,
  team_role varchar(16) NOT NULL DEFAULT 'member',
  added_by_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  joined_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  CONSTRAINT team_memberships_pk PRIMARY KEY (organization_id, team_id, user_id),
  CONSTRAINT team_memberships_role_ck CHECK (team_role IN ('lead', 'member')),
  CONSTRAINT team_memberships_team_fk FOREIGN KEY (organization_id, team_id)
    REFERENCES public.teams(organization_id, id) ON DELETE CASCADE,
  CONSTRAINT team_memberships_org_member_fk FOREIGN KEY (organization_id, user_id)
    REFERENCES public.organization_memberships(organization_id, user_id) ON DELETE CASCADE
);

ALTER TABLE public.organization_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teams FORCE ROW LEVEL SECURITY;
ALTER TABLE public.team_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_memberships FORCE ROW LEVEL SECURITY;

CREATE FUNCTION worksphere_auth.can_manage_organization_teams(requested_organization_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_memberships AS membership
    WHERE membership.organization_id = requested_organization_id
      AND membership.user_id = worksphere_auth.current_actor_id()
      AND membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
  )
$function$;

CREATE FUNCTION worksphere_auth.can_manage_organization_invitations(
  requested_organization_id uuid,
  requested_role public.membership_role
)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_memberships AS membership
    WHERE membership.organization_id = requested_organization_id
      AND membership.user_id = worksphere_auth.current_actor_id()
      AND (
        membership.role = 'owner'::public.membership_role
        OR (membership.role = 'admin'::public.membership_role
            AND requested_role IN ('manager'::public.membership_role, 'member'::public.membership_role))
      )
  )
$function$;

CREATE FUNCTION worksphere_auth.list_manageable_organization_members(requested_organization_id uuid)
RETURNS TABLE(user_id uuid, full_name varchar, membership_role public.membership_role, joined_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
  SELECT target.user_id, user_record.full_name, target.role, target.joined_at
  FROM public.organization_memberships AS actor
  JOIN public.organization_memberships AS target
    ON target.organization_id = actor.organization_id
  JOIN public.users AS user_record ON user_record.id = target.user_id
  WHERE actor.organization_id = requested_organization_id
    AND actor.user_id = worksphere_auth.current_actor_id()
    AND actor.role IN ('owner'::public.membership_role, 'admin'::public.membership_role, 'manager'::public.membership_role)
  ORDER BY target.joined_at, target.user_id
$function$;

CREATE FUNCTION worksphere_auth.accept_organization_invitation(requested_token_digest bytea)
RETURNS TABLE(outcome text, organization_id uuid, invited_role public.membership_role, joined_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid;
  actor_email varchar;
  invitation public.organization_invitations%ROWTYPE;
  inserted_joined_at timestamptz;
BEGIN
  actor_id := worksphere_auth.current_actor_id();
  IF actor_id IS NULL OR requested_token_digest IS NULL OR pg_catalog.octet_length(requested_token_digest) <> 32 THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT candidate.* INTO invitation
  FROM public.organization_invitations AS candidate
  WHERE candidate.token_digest = requested_token_digest
  FOR UPDATE;
  IF NOT FOUND OR invitation.accepted_at IS NOT NULL OR invitation.revoked_at IS NOT NULL
     OR invitation.expires_at <= pg_catalog.statement_timestamp() THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT account.email INTO actor_email
  FROM public.users AS account
  WHERE account.id = actor_id;
  IF actor_email IS NULL OR pg_catalog.lower(actor_email) <> invitation.email THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  INSERT INTO public.organization_memberships (organization_id, user_id, role)
  VALUES (invitation.organization_id, actor_id, invitation.invited_role)
  ON CONFLICT ON CONSTRAINT organization_memberships_organization_id_user_id_key DO NOTHING
  RETURNING joined_at INTO inserted_joined_at;
  IF inserted_joined_at IS NULL THEN
    RETURN QUERY SELECT 'already_member'::text, invitation.organization_id, invitation.invited_role, NULL::timestamptz;
    RETURN;
  END IF;

  UPDATE public.organization_invitations AS current_invitation
  SET accepted_at = pg_catalog.statement_timestamp(), accepted_by_user_id = actor_id
  WHERE current_invitation.id = invitation.id;

  RETURN QUERY SELECT 'accepted'::text, invitation.organization_id, invitation.invited_role, inserted_joined_at;
END
$function$;


CREATE POLICY ws_internal_owner_access ON public.organization_invitations TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY organization_invitations_manager_read ON public.organization_invitations
  FOR SELECT TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_organization_invitations(organization_id, invited_role));
CREATE POLICY organization_invitations_manager_insert ON public.organization_invitations
  FOR INSERT TO worksphere_app
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND invited_by_user_id = worksphere_auth.current_actor_id()
    AND worksphere_auth.can_manage_organization_invitations(organization_id, invited_role));
CREATE POLICY organization_invitations_manager_revoke ON public.organization_invitations
  FOR UPDATE TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND accepted_at IS NULL AND revoked_at IS NULL
    AND worksphere_auth.can_manage_organization_invitations(organization_id, invited_role))
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND accepted_at IS NULL AND revoked_at IS NOT NULL
    AND revoked_by_user_id = worksphere_auth.current_actor_id()
    AND worksphere_auth.can_manage_organization_invitations(organization_id, invited_role));

CREATE POLICY ws_internal_owner_access ON public.teams TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY teams_member_read ON public.teams
  FOR SELECT TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id));
CREATE POLICY teams_manager_insert ON public.teams
  FOR INSERT TO worksphere_app
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND created_by_user_id = worksphere_auth.current_actor_id()
    AND worksphere_auth.can_manage_organization_teams(organization_id));
CREATE POLICY teams_manager_update ON public.teams
  FOR UPDATE TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_organization_teams(organization_id))
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_organization_teams(organization_id));

CREATE POLICY ws_internal_owner_access ON public.team_memberships TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY team_memberships_member_read ON public.team_memberships
  FOR SELECT TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id));
CREATE POLICY team_memberships_manager_insert ON public.team_memberships
  FOR INSERT TO worksphere_app
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND added_by_user_id = worksphere_auth.current_actor_id()
    AND worksphere_auth.can_manage_organization_teams(organization_id));
CREATE POLICY team_memberships_manager_update ON public.team_memberships
  FOR UPDATE TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_organization_teams(organization_id))
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_organization_teams(organization_id));
CREATE POLICY team_memberships_manager_delete ON public.team_memberships
  FOR DELETE TO worksphere_app
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_organization_teams(organization_id));

ALTER FUNCTION worksphere_auth.can_manage_organization_teams(uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.can_manage_organization_invitations(uuid, public.membership_role) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.list_manageable_organization_members(uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.accept_organization_invitation(bytea) OWNER TO worksphere_migrator;

REVOKE ALL ON FUNCTION worksphere_auth.can_manage_organization_teams(uuid) FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.can_manage_organization_invitations(uuid, public.membership_role) FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.list_manageable_organization_members(uuid) FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.accept_organization_invitation(bytea) FROM PUBLIC, worksphere_app, worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.can_manage_organization_teams(uuid) TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.can_manage_organization_invitations(uuid, public.membership_role) TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.list_manageable_organization_members(uuid) TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.accept_organization_invitation(bytea) TO worksphere_app;

REVOKE ALL PRIVILEGES ON TABLE public.organization_invitations, public.teams, public.team_memberships
  FROM PUBLIC, worksphere_app, worksphere_authn;
GRANT SELECT (id, organization_id, email, invited_role, invited_by_user_id, created_at, expires_at,
              accepted_at, accepted_by_user_id, revoked_at, revoked_by_user_id)
  ON TABLE public.organization_invitations TO worksphere_app;
GRANT INSERT (organization_id, email, invited_role, token_digest, invited_by_user_id, expires_at)
  ON TABLE public.organization_invitations TO worksphere_app;
GRANT UPDATE (revoked_at, revoked_by_user_id)
  ON TABLE public.organization_invitations TO worksphere_app;

GRANT SELECT ON TABLE public.teams TO worksphere_app;
GRANT INSERT (organization_id, name, description, created_by_user_id)
  ON TABLE public.teams TO worksphere_app;
GRANT UPDATE (name, description) ON TABLE public.teams TO worksphere_app;

GRANT SELECT ON TABLE public.team_memberships TO worksphere_app;
GRANT INSERT (organization_id, team_id, user_id, team_role, added_by_user_id)
  ON TABLE public.team_memberships TO worksphere_app;
GRANT UPDATE (team_role) ON TABLE public.team_memberships TO worksphere_app;
GRANT DELETE ON TABLE public.team_memberships TO worksphere_app;

CREATE TRIGGER teams_touch_updated_at
  BEFORE UPDATE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION public.touch_task_management_updated_at();
