-- WorkSphere: narrowly scoped SECURITY DEFINER functions for self-service
-- organization creation and organization member management.

BEGIN;

DO $preconditions$
DECLARE
  protected_count integer;
  actor_fn regprocedure := pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()');
  actor_fn_ok integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator') OR
     NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app') OR
     NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn') THEN
    RAISE EXCEPTION 'Migration 0013 requires worksphere_migrator, worksphere_app, and worksphere_authn roles';
  END IF;

  SELECT pg_catalog.count(*) INTO protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('organizations', 'organization_memberships', 'team_memberships')
    AND relation.relkind IN ('r', 'p')
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  IF protected_count <> 3 THEN
    RAISE EXCEPTION 'Migration 0013 requires organizations, organization_memberships, and team_memberships to remain owned by worksphere_migrator with FORCE ROW LEVEL SECURITY';
  END IF;

  IF actor_fn IS NULL THEN
    RAISE EXCEPTION 'Migration 0013 requires worksphere_auth.current_actor_id()';
  END IF;

  SELECT pg_catalog.count(*) INTO actor_fn_ok
  FROM pg_catalog.pg_proc AS fn
  JOIN pg_catalog.pg_roles AS owner ON owner.oid = fn.proowner
  WHERE fn.oid = actor_fn
    AND owner.rolname = 'worksphere_migrator'
    AND fn.prosecdef
    AND fn.proconfig @> ARRAY['search_path=pg_catalog, public', 'row_security=on'];
  IF actor_fn_ok <> 1 OR
     NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_auth.current_actor_id()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Migration 0013 requires hardened worksphere_auth.current_actor_id() executable by worksphere_app';
  END IF;

  IF pg_catalog.to_regprocedure('worksphere_auth.create_organization(text,text)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.update_organization_member_role(uuid,uuid,public.membership_role)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.remove_organization_member(uuid,uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0013 found an existing organization management function; refusing to overwrite';
  END IF;
END
$preconditions$;

CREATE FUNCTION worksphere_auth.create_organization(
  requested_name text,
  requested_slug text
)
RETURNS TABLE(
  outcome text,
  organization_id uuid,
  name varchar,
  slug varchar,
  role public.membership_role,
  created_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid;
  trimmed_name text;
  normalized_slug text;
  created_org public.organizations%ROWTYPE;
BEGIN
  actor_id := worksphere_auth.current_actor_id();
  IF actor_id IS NULL THEN
    RETURN QUERY SELECT 'unauthenticated'::text, NULL::uuid, NULL::varchar, NULL::varchar, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  trimmed_name := pg_catalog.btrim(requested_name);
  normalized_slug := pg_catalog.lower(pg_catalog.btrim(requested_slug));

  IF trimmed_name IS NULL OR pg_catalog.length(trimmed_name) < 1 OR pg_catalog.length(trimmed_name) > 160 OR
     normalized_slug IS NULL OR pg_catalog.length(normalized_slug) < 1 OR pg_catalog.length(normalized_slug) > 80 OR
     normalized_slug !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' THEN
    RETURN QUERY SELECT 'invalid_input'::text, NULL::uuid, NULL::varchar, NULL::varchar, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  INSERT INTO public.organizations (name, slug)
  VALUES (trimmed_name, normalized_slug)
  ON CONFLICT (slug) DO NOTHING
  RETURNING * INTO created_org;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'slug_conflict'::text, NULL::uuid, NULL::varchar, NULL::varchar, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  INSERT INTO public.organization_memberships (organization_id, user_id, role)
  VALUES (created_org.id, actor_id, 'owner'::public.membership_role);

  RETURN QUERY SELECT 'created'::text, created_org.id, created_org.name, created_org.slug, 'owner'::public.membership_role, created_org.created_at;
END
$function$;

CREATE FUNCTION worksphere_auth.update_organization_member_role(
  requested_organization_id uuid,
  requested_user_id uuid,
  requested_role public.membership_role
)
RETURNS TABLE(
  outcome text,
  organization_id uuid,
  user_id uuid,
  role public.membership_role,
  joined_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid;
  current_org_id uuid;
  locked_org_id uuid;
  actor_role public.membership_role;
  target_role public.membership_role;
  target_joined_at timestamptz;
  owner_count bigint;
BEGIN
  actor_id := worksphere_auth.current_actor_id();
  current_org_id := NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid;

  IF actor_id IS NULL OR requested_organization_id IS NULL OR requested_user_id IS NULL OR
     requested_role IS NULL OR current_org_id IS DISTINCT FROM requested_organization_id THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::uuid, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  -- Lock parent organization row first to serialize concurrent role/removal updates.
  SELECT org.id INTO locked_org_id
  FROM public.organizations AS org
  WHERE org.id = requested_organization_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT membership.role INTO actor_role
  FROM public.organization_memberships AS membership
  WHERE membership.organization_id = requested_organization_id
    AND membership.user_id = actor_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::uuid, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT membership.role, membership.joined_at INTO target_role, target_joined_at
  FROM public.organization_memberships AS membership
  WHERE membership.organization_id = requested_organization_id
    AND membership.user_id = requested_user_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  IF actor_role NOT IN ('owner'::public.membership_role, 'admin'::public.membership_role) THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::uuid, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  IF actor_role = 'admin'::public.membership_role AND (
       target_role IN ('owner'::public.membership_role, 'admin'::public.membership_role) OR
       requested_role IN ('owner'::public.membership_role, 'admin'::public.membership_role)
     ) THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::uuid, NULL::uuid, NULL::public.membership_role, NULL::timestamptz;
    RETURN;
  END IF;

  IF target_role = 'owner'::public.membership_role AND requested_role <> 'owner'::public.membership_role THEN
    SELECT pg_catalog.count(*) INTO owner_count
    FROM public.organization_memberships AS membership
    WHERE membership.organization_id = requested_organization_id
      AND membership.role = 'owner'::public.membership_role;
    IF owner_count <= 1 THEN
      RETURN QUERY SELECT 'last_owner_protected'::text, requested_organization_id, requested_user_id, target_role, target_joined_at;
      RETURN;
    END IF;
  END IF;

  UPDATE public.organization_memberships AS membership
  SET role = requested_role
  WHERE membership.organization_id = requested_organization_id
    AND membership.user_id = requested_user_id;

  RETURN QUERY SELECT 'updated'::text, requested_organization_id, requested_user_id, requested_role, target_joined_at;
END
$function$;

CREATE FUNCTION worksphere_auth.remove_organization_member(
  requested_organization_id uuid,
  requested_user_id uuid
)
RETURNS TABLE(
  outcome text,
  organization_id uuid,
  user_id uuid
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  actor_id uuid;
  current_org_id uuid;
  locked_org_id uuid;
  actor_role public.membership_role;
  target_role public.membership_role;
  owner_count bigint;
BEGIN
  actor_id := worksphere_auth.current_actor_id();
  current_org_id := NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid;

  IF actor_id IS NULL OR requested_organization_id IS NULL OR requested_user_id IS NULL OR
     current_org_id IS DISTINCT FROM requested_organization_id THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  -- Lock parent organization row first to serialize concurrent role/removal updates.
  SELECT org.id INTO locked_org_id
  FROM public.organizations AS org
  WHERE org.id = requested_organization_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  SELECT membership.role INTO actor_role
  FROM public.organization_memberships AS membership
  WHERE membership.organization_id = requested_organization_id
    AND membership.user_id = actor_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  SELECT membership.role INTO target_role
  FROM public.organization_memberships AS membership
  WHERE membership.organization_id = requested_organization_id
    AND membership.user_id = requested_user_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  IF NOT (
    actor_id = requested_user_id OR
    actor_role = 'owner'::public.membership_role OR
    (actor_role = 'admin'::public.membership_role AND
     target_role IN ('manager'::public.membership_role, 'member'::public.membership_role))
  ) THEN
    RETURN QUERY SELECT 'forbidden'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  IF target_role = 'owner'::public.membership_role THEN
    SELECT pg_catalog.count(*) INTO owner_count
    FROM public.organization_memberships AS membership
    WHERE membership.organization_id = requested_organization_id
      AND membership.role = 'owner'::public.membership_role;
    IF owner_count <= 1 THEN
      RETURN QUERY SELECT 'last_owner_protected'::text, requested_organization_id, requested_user_id;
      RETURN;
    END IF;
  END IF;

  -- Dependent team_memberships rows cascade via team_memberships_org_member_fk.
  DELETE FROM public.organization_memberships AS membership
  WHERE membership.organization_id = requested_organization_id
    AND membership.user_id = requested_user_id;

  RETURN QUERY SELECT 'removed'::text, requested_organization_id, requested_user_id;
END
$function$;

ALTER FUNCTION worksphere_auth.create_organization(text, text) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.update_organization_member_role(uuid, uuid, public.membership_role) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.remove_organization_member(uuid, uuid) OWNER TO worksphere_migrator;

REVOKE ALL ON FUNCTION worksphere_auth.create_organization(text, text) FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.update_organization_member_role(uuid, uuid, public.membership_role) FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.remove_organization_member(uuid, uuid) FROM PUBLIC, worksphere_app, worksphere_authn;

GRANT EXECUTE ON FUNCTION worksphere_auth.create_organization(text, text) TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.update_organization_member_role(uuid, uuid, public.membership_role) TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.remove_organization_member(uuid, uuid) TO worksphere_app;

COMMIT;
