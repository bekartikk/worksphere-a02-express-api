-- WorkSphere: session-backed organization discovery and separate platform admins.
-- Apply only through the approved migration runner; do not execute manually.

BEGIN;

DO $preconditions$
DECLARE
  protected_count integer;
  owner_policy_count integer;
BEGIN
  IF current_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'Migration 0005 must run as worksphere_migrator';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace AS namespace
    WHERE namespace.nspname = 'worksphere_auth'
      AND namespace.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator')
  ) THEN
    RAISE EXCEPTION 'Migration 0005 requires worksphere_auth owned by worksphere_migrator';
  END IF;

  SELECT pg_catalog.count(*) INTO protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation.relowner
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('organizations', 'organization_memberships', 'user_sessions')
    AND relation.relkind IN ('r', 'p')
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND owner_role.rolname = 'worksphere_migrator';
  IF protected_count <> 3 THEN
    RAISE EXCEPTION 'Migration 0005 requires the existing organization and session tables to remain FORCE RLS protected';
  END IF;

  IF pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()') IS NULL THEN
    RAISE EXCEPTION 'Migration 0005 requires the existing session-backed actor function';
  END IF;
  SELECT pg_catalog.count(*) INTO owner_policy_count
  FROM pg_catalog.pg_policies AS policy
  WHERE policy.schemaname = 'public'
      AND policy.tablename IN ('organizations', 'organization_memberships', 'user_sessions')
      AND policy.policyname = 'ws_internal_owner_access'
      AND policy.roles @> ARRAY['worksphere_migrator']::name[]
      AND policy.qual = 'true'
      AND policy.with_check = 'true';
  IF owner_policy_count <> 3 THEN
    RAISE EXCEPTION 'Migration 0005 requires the existing scoped migration-owner RLS policies';
  END IF;
END
$preconditions$;

-- No foreign key is used so that revoked grants remain as audit history even if
-- a user account is later removed. Provisioning is operator-only via the
-- worksphere_migrator credential; no runtime or auth-service role can write it.
CREATE TABLE worksphere_auth.platform_admin_grants (
  grant_id uuid PRIMARY KEY DEFAULT public.gen_random_uuid(),
  user_id uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  granted_by text NOT NULL CHECK (granted_by = pg_catalog.btrim(granted_by) AND pg_catalog.length(granted_by) BETWEEN 1 AND 160),
  grant_reference text NOT NULL CHECK (grant_reference = pg_catalog.btrim(grant_reference) AND pg_catalog.length(grant_reference) BETWEEN 1 AND 200),
  revoked_at timestamptz,
  revoked_by text,
  revocation_reference text,
  CHECK ((revoked_at IS NULL AND revoked_by IS NULL AND revocation_reference IS NULL) OR
         (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revocation_reference IS NOT NULL AND
          revoked_by = pg_catalog.btrim(revoked_by) AND pg_catalog.length(revoked_by) BETWEEN 1 AND 160 AND
          revocation_reference = pg_catalog.btrim(revocation_reference) AND pg_catalog.length(revocation_reference) BETWEEN 1 AND 200))
);
CREATE UNIQUE INDEX platform_admin_grants_one_active_user_idx
  ON worksphere_auth.platform_admin_grants (user_id)
  WHERE revoked_at IS NULL;

ALTER TABLE worksphere_auth.platform_admin_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE worksphere_auth.platform_admin_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_admin_grants_migrator_only
  ON worksphere_auth.platform_admin_grants
  FOR ALL TO worksphere_migrator
  USING (true)
  WITH CHECK (true);

CREATE FUNCTION worksphere_auth.list_current_organizations()
RETURNS TABLE (
  organization_id uuid,
  organization_name varchar,
  organization_slug varchar,
  membership_role public.membership_role,
  created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $function$
  SELECT organization.id, organization.name, organization.slug, membership.role, organization.created_at
  FROM public.organization_memberships AS membership
  JOIN public.organizations AS organization ON organization.id = membership.organization_id
  WHERE membership.user_id = worksphere_auth.current_actor_id()
  ORDER BY organization.created_at, organization.id
$function$;

CREATE FUNCTION worksphere_auth.is_current_platform_admin()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM worksphere_auth.platform_admin_grants AS admin_grant
    WHERE admin_grant.user_id = worksphere_auth.current_actor_id()
      AND admin_grant.revoked_at IS NULL
  )
$function$;

ALTER FUNCTION worksphere_auth.list_current_organizations() OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.is_current_platform_admin() OWNER TO worksphere_migrator;

REVOKE ALL ON TABLE worksphere_auth.platform_admin_grants FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.list_current_organizations() FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.is_current_platform_admin() FROM PUBLIC, worksphere_app, worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.list_current_organizations() TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.is_current_platform_admin() TO worksphere_app;

COMMIT;
