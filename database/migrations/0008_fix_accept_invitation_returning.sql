-- Forward-only fix for invitation acceptance RETURNING column ambiguity.
-- Migrations 0001-0007 remain immutable prerequisites.
-- The migration runner owns this transaction.

DO $preconditions$
DECLARE
  role_count integer;
  protected_count integer;
  accept_fn_ok boolean;
BEGIN
  IF current_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'Migration 0008 must run as worksphere_migrator';
  END IF;

  SELECT pg_catalog.count(*) INTO role_count
  FROM pg_catalog.pg_roles AS role
  WHERE role.rolname IN ('worksphere_app', 'worksphere_authn', 'worksphere_migrator')
    AND role.rolcanlogin
    AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
    AND NOT role.rolbypassrls AND NOT role.rolinherit AND NOT role.rolreplication;
  IF role_count <> 3 THEN
    RAISE EXCEPTION 'Migration 0008 requires the existing restricted WorkSphere roles';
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
    RAISE EXCEPTION 'Migration 0008 requires isolated WorkSphere roles with no role memberships';
  END IF;

  SELECT pg_catalog.count(*) INTO protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('users', 'organization_memberships', 'user_sessions', 'organization_invitations')
    AND relation.relkind IN ('r', 'p') AND relation.relrowsecurity AND relation.relforcerowsecurity
    AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  IF protected_count <> 4 THEN
    RAISE EXCEPTION 'Migration 0008 requires identity, session, and invitation tables to remain owned and FORCE RLS protected';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS function_record
    JOIN pg_catalog.pg_roles AS owner ON owner.oid = function_record.proowner
    WHERE function_record.oid = pg_catalog.to_regprocedure('worksphere_auth.accept_organization_invitation(bytea)')
      AND owner.rolname = 'worksphere_migrator'
      AND function_record.prosecdef
      AND function_record.proconfig @> ARRAY['search_path=pg_catalog, public, worksphere_auth, pg_temp', 'row_security=on']
  ) INTO accept_fn_ok;
  IF NOT accept_fn_ok THEN
    RAISE EXCEPTION 'Migration 0008 requires the migration-owned worksphere_auth.accept_organization_invitation(bytea) function from migration 0007';
  END IF;
END
$preconditions$;

CREATE OR REPLACE FUNCTION worksphere_auth.accept_organization_invitation(requested_token_digest bytea)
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
  RETURNING public.organization_memberships.joined_at INTO inserted_joined_at;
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

ALTER FUNCTION worksphere_auth.accept_organization_invitation(bytea) OWNER TO worksphere_migrator;
REVOKE ALL ON FUNCTION worksphere_auth.accept_organization_invitation(bytea) FROM PUBLIC, worksphere_app, worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.accept_organization_invitation(bytea) TO worksphere_app;
