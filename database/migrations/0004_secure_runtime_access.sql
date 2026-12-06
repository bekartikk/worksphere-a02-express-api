-- Secure runtime access with a separately isolated authentication capability.
-- Requires pre-provisioned worksphere_app, worksphere_authn, and worksphere_migrator.
-- This migration does not create roles or provision ticket-signing key material.

BEGIN;

DO $role_and_policy_check$
DECLARE
  runtime_role pg_catalog.pg_roles%ROWTYPE;
  auth_role pg_catalog.pg_roles%ROWTYPE;
  migrator_role pg_catalog.pg_roles%ROWTYPE;
  protected_table_count integer;
BEGIN
  IF current_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'migration 0004 must run as worksphere_migrator';
  END IF;

  SELECT * INTO runtime_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app';
  SELECT * INTO auth_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn';
  SELECT * INTO migrator_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator';
  IF runtime_role.oid IS NULL OR auth_role.oid IS NULL OR migrator_role.oid IS NULL THEN
    RAISE EXCEPTION 'Provision worksphere_app, worksphere_authn, and worksphere_migrator before migration 0004';
  END IF;

  IF NOT runtime_role.rolcanlogin OR runtime_role.rolsuper OR runtime_role.rolcreatedb OR
     runtime_role.rolcreaterole OR runtime_role.rolbypassrls OR runtime_role.rolinherit OR runtime_role.rolreplication THEN
    RAISE EXCEPTION 'worksphere_app must be LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION';
  END IF;
  IF NOT auth_role.rolcanlogin OR auth_role.rolsuper OR auth_role.rolcreatedb OR
     auth_role.rolcreaterole OR auth_role.rolbypassrls OR auth_role.rolinherit OR auth_role.rolreplication THEN
    RAISE EXCEPTION 'worksphere_authn must be LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION';
  END IF;
  IF NOT migrator_role.rolcanlogin OR migrator_role.rolsuper OR migrator_role.rolbypassrls OR
     migrator_role.rolinherit OR migrator_role.rolcreatedb OR migrator_role.rolcreaterole OR migrator_role.rolreplication THEN
    RAISE EXCEPTION 'worksphere_migrator must be LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members AS membership
    WHERE (
      membership.member IN (runtime_role.oid, auth_role.oid, migrator_role.oid)
      OR membership.roleid IN (runtime_role.oid, auth_role.oid, migrator_role.oid)
    )
    AND NOT COALESCE(
      membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'neondb_owner')
      AND membership.grantor = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'cloud_admin')
      AND membership.admin_option
      AND NOT membership.inherit_option
      AND NOT membership.set_option
      AND membership.roleid IN (runtime_role.oid, auth_role.oid, migrator_role.oid),
      false
    )
  ) THEN
    RAISE EXCEPTION 'WorkSphere application, auth, and migration roles must not have role memberships';
  END IF;
  IF NOT pg_catalog.has_database_privilege(migrator_role.oid, pg_catalog.current_database(), 'CONNECT') OR
     NOT pg_catalog.has_database_privilege(migrator_role.oid, pg_catalog.current_database(), 'CREATE') OR
     NOT pg_catalog.has_schema_privilege(migrator_role.oid, 'public', 'USAGE') OR
     NOT pg_catalog.has_schema_privilege(migrator_role.oid, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'worksphere_migrator requires database CONNECT/CREATE and public USAGE/CREATE';
  END IF;
  SELECT pg_catalog.count(*) INTO protected_table_count
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relname IN ('organizations', 'users', 'organization_memberships', 'user_sessions')
    AND relation.relkind IN ('r', 'p');
  IF protected_table_count <> 4 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname IN ('organizations', 'users', 'organization_memberships', 'user_sessions')
      AND relation.relowner <> migrator_role.oid
  ) THEN
    RAISE EXCEPTION 'worksphere_migrator must own the four existing identity/session tables';
  END IF;
  IF pg_catalog.to_regclass('worksphere_meta.schema_migrations') IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace AS namespace
    WHERE namespace.nspname = 'worksphere_meta' AND namespace.nspowner = migrator_role.oid
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'worksphere_meta' AND relation.relname = 'schema_migrations'
      AND relation.relowner = migrator_role.oid
  ) THEN
    RAISE EXCEPTION 'worksphere_migrator must own the migration schema and history table';
  END IF;
  IF pg_catalog.has_database_privilege(runtime_role.oid, pg_catalog.current_database(), 'CREATE') OR
     pg_catalog.has_database_privilege(auth_role.oid, pg_catalog.current_database(), 'CREATE') OR
     NOT pg_catalog.has_database_privilege(runtime_role.oid, pg_catalog.current_database(), 'CONNECT') OR
     NOT pg_catalog.has_database_privilege(auth_role.oid, pg_catalog.current_database(), 'CONNECT') THEN
    RAISE EXCEPTION 'Runtime roles require CONNECT and must not have database CREATE';
  END IF;
  IF pg_catalog.has_schema_privilege(runtime_role.oid, 'public', 'CREATE') OR
     pg_catalog.has_schema_privilege(auth_role.oid, 'public', 'CREATE') OR
     NOT pg_catalog.has_schema_privilege(runtime_role.oid, 'public', 'USAGE') OR
     NOT pg_catalog.has_schema_privilege(auth_role.oid, 'public', 'USAGE') THEN
    RAISE EXCEPTION 'Runtime roles require public USAGE and must not have public CREATE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE relnamespace IN (
      'public'::regnamespace,
      pg_catalog.to_regnamespace('worksphere_auth'),
      pg_catalog.to_regnamespace('worksphere_meta')
    ) AND relowner IN (runtime_role.oid, auth_role.oid)
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS proc
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = proc.pronamespace
    WHERE namespace.nspname IN ('public', 'worksphere_auth', 'worksphere_meta')
      AND proc.proowner IN (runtime_role.oid, auth_role.oid)
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace
    WHERE nspname IN ('public', 'worksphere_auth', 'worksphere_meta')
      AND nspowner IN (runtime_role.oid, auth_role.oid)
  ) THEN
    RAISE EXCEPTION 'Runtime roles must not own WorkSphere tables or schemas';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'worksphere_meta' AND relation.relname = 'schema_migrations'
      AND relation.relowner IN (runtime_role.oid, auth_role.oid)
  ) THEN
    RAISE EXCEPTION 'Runtime roles must not own migration history';
  END IF;

  -- Migrations 0001 and 0002 are the only accepted pre-existing policy set.
  -- An extra permissive policy would OR with the policies created below.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies AS p
    WHERE p.schemaname = 'public'
      AND p.tablename IN ('organizations', 'users', 'organization_memberships', 'user_sessions')
      AND NOT (
        (p.tablename = 'organizations' AND p.policyname = 'organizations_tenant_isolation') OR
        (p.tablename = 'organization_memberships' AND p.policyname IN (
          'memberships_tenant_isolation', 'memberships_read_scope', 'memberships_insert_scope',
          'memberships_update_scope', 'memberships_delete_scope'
        ))
      )
  ) THEN
    RAISE EXCEPTION 'Unexpected RLS policy exists on a protected WorkSphere table';
  END IF;
END
$role_and_policy_check$;

CREATE SCHEMA worksphere_auth AUTHORIZATION worksphere_migrator;
REVOKE ALL ON SCHEMA worksphere_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA worksphere_auth TO worksphere_app, worksphere_authn;

-- The ticket key is loaded only by the SECURITY DEFINER verifier. Provisioning
-- must insert the matching 32-byte key out of band; this migration creates none.
CREATE TABLE worksphere_auth.login_ticket_keys (
  key_id text PRIMARY KEY CHECK (key_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  key_bytes bytea NOT NULL CHECK (octet_length(key_bytes) = 32),
  environment_id text NOT NULL CHECK (environment_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  database_identity text NOT NULL CHECK (database_identity ~ '^[A-Za-z0-9_.-]{1,63}$'),
  audience text NOT NULL CHECK (audience ~ '^[A-Za-z0-9][A-Za-z0-9:._-]{0,254}$'),
  CHECK (audience = 'worksphere:' || environment_id || ':' || database_identity),
  valid_until timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

CREATE TABLE worksphere_auth.login_ticket_nonces (
  nonce_hash bytea PRIMARY KEY CHECK (octet_length(nonce_hash) = 32),
  expires_at timestamptz NOT NULL
);
CREATE INDEX login_ticket_nonces_expiry_idx ON worksphere_auth.login_ticket_nonces(expires_at);
ALTER TABLE worksphere_auth.login_ticket_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE worksphere_auth.login_ticket_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE worksphere_auth.login_ticket_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE worksphere_auth.login_ticket_nonces FORCE ROW LEVEL SECURITY;

-- Fixed transaction-local context derives identity from a live session digest.
CREATE FUNCTION worksphere_auth.current_actor_id()
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
DECLARE
  token_hex text := pg_catalog.current_setting('app.current_session_token_hash', true);
  actor_id uuid;
BEGIN
  IF token_hex IS NULL OR token_hex !~ '^[0-9a-fA-F]{64}$' THEN RETURN NULL; END IF;
  SELECT session.user_id INTO actor_id
  FROM public.user_sessions AS session
  WHERE session.token_hash = pg_catalog.decode(token_hex, 'hex')
    AND session.revoked_at IS NULL
    AND session.expires_at > pg_catalog.statement_timestamp()
  LIMIT 1;
  RETURN actor_id;
END
$function$;

CREATE FUNCTION worksphere_auth.is_current_member(requested_organization_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_memberships AS membership
    WHERE membership.user_id = worksphere_auth.current_actor_id()
      AND membership.organization_id = requested_organization_id
  )
$function$;

CREATE FUNCTION worksphere_auth.can_manage_current_organization(requested_organization_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_memberships AS membership
    WHERE membership.user_id = worksphere_auth.current_actor_id()
      AND membership.organization_id = requested_organization_id
      AND membership.role IN ('owner'::public.membership_role, 'admin'::public.membership_role)
  )
$function$;

-- Only the isolated auth process can retrieve a password hash for scrypt
-- verification. It never receives table access or a generic-query interface.
CREATE FUNCTION worksphere_auth.lookup_user_for_login(requested_email text)
RETURNS TABLE (id uuid, email varchar, password_hash text, full_name varchar, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
  SELECT user_record.id, user_record.email, user_record.password_hash,
         user_record.full_name, user_record.created_at
  FROM public.users AS user_record
  WHERE user_record.email = requested_email
  LIMIT 1
$function$;

CREATE FUNCTION worksphere_auth.register_user(
  requested_email text, requested_password_hash text, requested_full_name text, requested_token_hash bytea
)
RETURNS TABLE (id uuid, email varchar, full_name varchar, created_at timestamptz, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
DECLARE
  created_user public.users%ROWTYPE;
  session_expiry timestamptz;
BEGIN
  IF requested_token_hash IS NULL OR pg_catalog.octet_length(requested_token_hash) <> 32 THEN
    RAISE EXCEPTION 'Registration request is invalid' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.users (email, password_hash, full_name)
  VALUES (pg_catalog.lower(pg_catalog.btrim(requested_email)), requested_password_hash, pg_catalog.btrim(requested_full_name))
  RETURNING * INTO created_user;
  INSERT INTO public.user_sessions (user_id, token_hash, expires_at)
  VALUES (created_user.id, requested_token_hash, pg_catalog.statement_timestamp() + interval '7 days')
  RETURNING public.user_sessions.expires_at INTO session_expiry;
  RETURN QUERY SELECT created_user.id, created_user.email, created_user.full_name,
                      created_user.created_at, session_expiry;
END
$function$;

-- A 30-second one-use HMAC ticket proves that the isolated auth process
-- verified the password before asking PostgreSQL to create a session.
CREATE FUNCTION worksphere_auth.create_login_session_ticket(
  requested_user_id uuid,
  requested_token_hash bytea,
  requested_audience text,
  ticket_expires_epoch_ms bigint,
  requested_nonce_hex text,
  requested_key_id text,
  requested_mac bytea
)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
DECLARE
  signing_key bytea;
  configured_audience text;
  configured_environment_id text;
  configured_database_identity text;
  expected_mac bytea;
  nonce_digest bytea;
  ticket_payload text;
  expiry_time timestamptz;
  difference integer := 0;
  byte_index integer;
  session_expiry timestamptz;
BEGIN
  IF requested_user_id IS NULL OR requested_token_hash IS NULL OR
     pg_catalog.octet_length(requested_token_hash) <> 32 OR
     requested_mac IS NULL OR pg_catalog.octet_length(requested_mac) <> 32 OR
     requested_audience IS NULL OR requested_audience !~ '^[A-Za-z0-9][A-Za-z0-9:._-]{0,254}$' OR
     requested_key_id IS NULL OR requested_key_id !~ '^[A-Za-z0-9_-]{1,64}$' OR
     requested_nonce_hex IS NULL OR requested_nonce_hex !~ '^[0-9a-f]{64}$' OR
     ticket_expires_epoch_ms IS NULL THEN
    RAISE EXCEPTION 'Invalid login authorization ticket' USING ERRCODE = '28000';
  END IF;
  expiry_time := pg_catalog.to_timestamp(ticket_expires_epoch_ms::double precision / 1000.0);
  IF expiry_time <= pg_catalog.clock_timestamp() OR
     expiry_time > pg_catalog.clock_timestamp() + interval '30 seconds' THEN
    RAISE EXCEPTION 'Invalid login authorization ticket' USING ERRCODE = '28000';
  END IF;
  SELECT key_record.key_bytes, key_record.audience, key_record.environment_id, key_record.database_identity
    INTO signing_key, configured_audience, configured_environment_id, configured_database_identity
  FROM worksphere_auth.login_ticket_keys AS key_record
  WHERE key_record.key_id = requested_key_id AND key_record.enabled
    AND (key_record.valid_until IS NULL OR key_record.valid_until > pg_catalog.clock_timestamp());
  IF signing_key IS NULL OR configured_database_identity IS DISTINCT FROM pg_catalog.current_database() OR
     configured_audience IS DISTINCT FROM ('worksphere:' || configured_environment_id || ':' || configured_database_identity) OR
     requested_audience IS DISTINCT FROM configured_audience THEN
    RAISE EXCEPTION 'Invalid login authorization ticket' USING ERRCODE = '28000';
  END IF;

  ticket_payload := 'worksphere-login-v1' || E'\n' || requested_key_id || E'\n' || requested_audience || E'\n' ||
    requested_user_id::text || E'\n' || pg_catalog.encode(requested_token_hash, 'hex') || E'\n' ||
    ticket_expires_epoch_ms::text || E'\n' || requested_nonce_hex;
  expected_mac := public.hmac(pg_catalog.convert_to(ticket_payload, 'UTF8'), signing_key, 'sha256');
  FOR byte_index IN 0..31 LOOP
    difference := difference | (pg_catalog.get_byte(expected_mac, byte_index) # pg_catalog.get_byte(requested_mac, byte_index));
  END LOOP;
  IF difference <> 0 THEN
    RAISE EXCEPTION 'Invalid login authorization ticket' USING ERRCODE = '28000';
  END IF;

  DELETE FROM worksphere_auth.login_ticket_nonces
  WHERE expires_at < pg_catalog.clock_timestamp() - interval '5 minutes';
  nonce_digest := public.digest(pg_catalog.decode(requested_nonce_hex, 'hex'), 'sha256');
  INSERT INTO worksphere_auth.login_ticket_nonces (nonce_hash, expires_at)
  VALUES (nonce_digest, expiry_time)
  ON CONFLICT (nonce_hash) DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid login authorization ticket' USING ERRCODE = '28000';
  END IF;

  INSERT INTO public.user_sessions (user_id, token_hash, expires_at)
  VALUES (requested_user_id, requested_token_hash, pg_catalog.statement_timestamp() + interval '7 days')
  RETURNING public.user_sessions.expires_at INTO session_expiry;
  RETURN session_expiry;
END
$function$;

CREATE FUNCTION worksphere_auth.authenticate_session(requested_token_hash bytea)
RETURNS TABLE (session_id uuid, user_id uuid, email varchar, full_name varchar, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
  SELECT session.id, session.user_id, user_record.email, user_record.full_name, user_record.created_at
  FROM public.user_sessions AS session
  JOIN public.users AS user_record ON user_record.id = session.user_id
  WHERE session.token_hash = requested_token_hash AND session.revoked_at IS NULL
    AND session.expires_at > pg_catalog.statement_timestamp()
  LIMIT 1
$function$;

CREATE FUNCTION worksphere_auth.revoke_session(requested_token_hash bytea)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public SET row_security = on
AS $function$
BEGIN
  UPDATE public.user_sessions
  SET revoked_at = COALESCE(revoked_at, pg_catalog.statement_timestamp())
  WHERE token_hash = requested_token_hash AND revoked_at IS NULL;
  RETURN FOUND;
END
$function$;

-- Make the trusted owner explicit even if the migration runner's connection
-- default changes. SECURITY DEFINER executes as migrator, still subject to RLS.
ALTER FUNCTION worksphere_auth.current_actor_id() OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.is_current_member(uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.can_manage_current_organization(uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.lookup_user_for_login(text) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.register_user(text, text, text, bytea) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.create_login_session_ticket(uuid, bytea, text, bigint, text, text, bytea) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.authenticate_session(bytea) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.revoke_session(bytea) OWNER TO worksphere_migrator;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA worksphere_auth FROM PUBLIC, worksphere_app, worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.current_actor_id() TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.is_current_member(uuid) TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.can_manage_current_organization(uuid) TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.authenticate_session(bytea) TO worksphere_app, worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.lookup_user_for_login(text) TO worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.register_user(text, text, text, bytea) TO worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.create_login_session_ticket(uuid, bytea, text, bigint, text, text, bytea) TO worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.revoke_session(bytea) TO worksphere_authn;

-- Migration 0001/0002 names are the only pre-existing policy names accepted.
DROP POLICY IF EXISTS organizations_tenant_isolation ON public.organizations;
DROP POLICY IF EXISTS memberships_tenant_isolation ON public.organization_memberships;
DROP POLICY IF EXISTS memberships_read_scope ON public.organization_memberships;
DROP POLICY IF EXISTS memberships_insert_scope ON public.organization_memberships;
DROP POLICY IF EXISTS memberships_update_scope ON public.organization_memberships;
DROP POLICY IF EXISTS memberships_delete_scope ON public.organization_memberships;

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;
ALTER TABLE public.organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions FORCE ROW LEVEL SECURITY;

-- Because FORCE applies to the table owner too, these narrowly scoped owner
-- policies allow only the trusted migration owner used by fixed definer code.
-- Neither runtime role is a member of worksphere_migrator.
CREATE POLICY ws_internal_owner_access ON public.organizations TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.users TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.organization_memberships TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON public.user_sessions TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON worksphere_auth.login_ticket_keys TO worksphere_migrator USING (true) WITH CHECK (true);
CREATE POLICY ws_internal_owner_access ON worksphere_auth.login_ticket_nonces TO worksphere_migrator USING (true) WITH CHECK (true);

CREATE POLICY organizations_member_read ON public.organizations
  FOR SELECT TO worksphere_app
  USING (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(id));
CREATE POLICY organizations_admin_update ON public.organizations
  FOR UPDATE TO worksphere_app
  USING (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(id))
  WITH CHECK (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(id));
CREATE POLICY users_self_read ON public.users FOR SELECT TO worksphere_app
  USING (id = worksphere_auth.current_actor_id());
CREATE POLICY memberships_self_or_member_read ON public.organization_memberships
  FOR SELECT TO worksphere_app
  USING (user_id = worksphere_auth.current_actor_id() OR (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.is_current_member(organization_id)));

-- No direct runtime table access to login keys, nonces, password hashes,
-- sessions, migration history, or membership DML.
REVOKE ALL PRIVILEGES ON TABLE public.organizations, public.users,
  public.organization_memberships, public.user_sessions FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL PRIVILEGES ON TABLE worksphere_auth.login_ticket_keys,
  worksphere_auth.login_ticket_nonces FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL PRIVILEGES ON SCHEMA worksphere_meta FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA worksphere_meta FROM PUBLIC, worksphere_app, worksphere_authn;
ALTER DEFAULT PRIVILEGES FOR ROLE worksphere_migrator IN SCHEMA worksphere_auth
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

GRANT SELECT ON TABLE public.organizations TO worksphere_app;
GRANT UPDATE (name, slug, updated_at) ON TABLE public.organizations TO worksphere_app;
GRANT SELECT (id, email, full_name, email_verified_at, created_at, updated_at)
  ON TABLE public.users TO worksphere_app;
GRANT SELECT ON TABLE public.organization_memberships TO worksphere_app;

COMMIT;
