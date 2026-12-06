-- WorkSphere: fix ambiguous ON CONFLICT (slug) in worksphere_auth.create_organization.

BEGIN;

DO $preconditions$
DECLARE
  protected_count integer;
  fn_oid regprocedure := pg_catalog.to_regprocedure('worksphere_auth.create_organization(text,text)');
  fn_ok integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator') OR
     NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app') OR
     NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn') THEN
    RAISE EXCEPTION 'Migration 0014 requires worksphere_migrator, worksphere_app, and worksphere_authn roles';
  END IF;

  SELECT pg_catalog.count(*) INTO protected_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('organizations', 'organization_memberships')
    AND relation.relkind IN ('r', 'p')
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  IF protected_count <> 2 THEN
    RAISE EXCEPTION 'Migration 0014 requires organizations and organization_memberships to remain owned by worksphere_migrator with FORCE ROW LEVEL SECURITY';
  END IF;

  IF fn_oid IS NULL THEN
    RAISE EXCEPTION 'Migration 0014 requires existing worksphere_auth.create_organization(text,text) from migration 0013';
  END IF;

  SELECT pg_catalog.count(*) INTO fn_ok
  FROM pg_catalog.pg_proc AS fn
  JOIN pg_catalog.pg_roles AS owner ON owner.oid = fn.proowner
  WHERE fn.oid = fn_oid
    AND owner.rolname = 'worksphere_migrator'
    AND fn.prosecdef;
  IF fn_ok <> 1 THEN
    RAISE EXCEPTION 'Migration 0014 requires worksphere_auth.create_organization to remain owned by worksphere_migrator and SECURITY DEFINER';
  END IF;
END
$preconditions$;

CREATE OR REPLACE FUNCTION worksphere_auth.create_organization(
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
  ON CONFLICT ON CONSTRAINT organizations_slug_key DO NOTHING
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

ALTER FUNCTION worksphere_auth.create_organization(text, text) OWNER TO worksphere_migrator;
REVOKE ALL ON FUNCTION worksphere_auth.create_organization(text, text) FROM PUBLIC, worksphere_app, worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.create_organization(text, text) TO worksphere_app;

COMMIT;
