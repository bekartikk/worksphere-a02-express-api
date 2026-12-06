-- Forward-only schema, forced RLS, column-level secret protection, and
-- authoritative PostgreSQL webhook replay ledger for A08 integrations.
-- Compatible with migrations 0001-0008 and independent of 0010.

DO $preconditions$
DECLARE
  app_role pg_catalog.pg_roles%ROWTYPE;
  auth_role pg_catalog.pg_roles%ROWTYPE;
  migrator_role pg_catalog.pg_roles%ROWTYPE;
  rel_record record;
BEGIN
  IF pg_catalog.to_regclass('public.organizations') IS NULL OR
     pg_catalog.to_regclass('public.users') IS NULL OR
     pg_catalog.to_regclass('public.organization_memberships') IS NULL OR
     pg_catalog.to_regnamespace('worksphere_auth') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.current_actor_id()') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.can_manage_current_organization(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Migration 0011 requires migrations 0001-0005 to be applied first';
  END IF;

  IF pg_catalog.to_regclass('public.tenant_integrations') IS NOT NULL OR
     pg_catalog.to_regclass('public.webhook_replay_ledger') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.load_tenant_webhook_delivery_secret(uuid,uuid)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.load_inbound_webhook_verification_secret(uuid,text,uuid)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.record_webhook_replay_delivery(text,uuid,uuid,text,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0011 found an existing integration artifact; refusing to adopt it';
  END IF;

  SELECT * INTO app_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app';
  SELECT * INTO auth_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn';
  SELECT * INTO migrator_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator';

  IF app_role.oid IS NULL OR auth_role.oid IS NULL OR migrator_role.oid IS NULL THEN
    RAISE EXCEPTION 'Required roles worksphere_app, worksphere_authn, and worksphere_migrator must exist';
  END IF;

  IF NOT app_role.rolcanlogin OR app_role.rolsuper OR app_role.rolcreatedb OR
     app_role.rolcreaterole OR app_role.rolbypassrls OR app_role.rolinherit OR app_role.rolreplication THEN
    RAISE EXCEPTION 'worksphere_app has unexpected elevated role attributes';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members AS membership
    WHERE membership.member IN (app_role.oid, auth_role.oid, migrator_role.oid)
  ) THEN
    RAISE EXCEPTION 'Runtime and migration roles must not have role memberships';
  END IF;

  FOR rel_record IN
    SELECT cls.relname, cls.relrowsecurity, cls.relforcerowsecurity
    FROM pg_catalog.pg_class AS cls
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = cls.relnamespace
    WHERE ns.nspname = 'public' AND cls.relname IN ('organizations', 'users', 'organization_memberships')
  LOOP
    IF NOT (rel_record.relrowsecurity AND rel_record.relforcerowsecurity) THEN
      RAISE EXCEPTION 'Protected table public.% must have FORCE ROW LEVEL SECURITY enabled', rel_record.relname;
    END IF;
  END LOOP;
END
$preconditions$;

CREATE TABLE public.tenant_integrations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('webhook', 'slack', 'github', 'email')),
  name varchar(80) NOT NULL CHECK (
    name = pg_catalog.btrim(name)
    AND pg_catalog.length(name) BETWEEN 2 AND 80
    AND name !~ E'[\\r\\n\\x00-\\x1f]'
  ),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  target_url text CHECK (
    target_url IS NULL
    OR (pg_catalog.length(target_url) BETWEEN 8 AND 2048 AND target_url LIKE 'https://%')
  ),
  events text[] NOT NULL CHECK (pg_catalog.cardinality(events) BETWEEN 1 AND 20),
  encrypted_signing_secret bytea NOT NULL CHECK (pg_catalog.octet_length(encrypted_signing_secret) >= 32),
  encryption_key_id varchar(64) NOT NULL CHECK (encryption_key_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  secret_fingerprint varchar(32) NOT NULL CHECK (secret_fingerprint ~ '^[0-9a-f]{12,32}$'),
  created_by_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  revoked_at timestamptz CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CONSTRAINT tenant_integrations_revoked_status_check CHECK (
    revoked_at IS NULL OR status = 'disabled'
  ),
  UNIQUE (id, organization_id)
);

CREATE INDEX tenant_integrations_org_created_idx
  ON public.tenant_integrations (organization_id, created_at DESC)
  WHERE revoked_at IS NULL;

CREATE INDEX tenant_integrations_org_provider_active_idx
  ON public.tenant_integrations (organization_id, provider, created_at DESC)
  WHERE revoked_at IS NULL AND status = 'active';

-- Authoritative multi-instance webhook replay ledger backed by composite PK uniqueness
-- scoped per (provider, organization_id, integration_id, delivery_id).
CREATE TABLE public.webhook_replay_ledger (
  provider text NOT NULL CHECK (provider IN ('worksphere', 'github', 'slack')),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  integration_id uuid NOT NULL,
  delivery_id varchar(255) NOT NULL CHECK (
    delivery_id = pg_catalog.btrim(delivery_id)
    AND pg_catalog.length(delivery_id) BETWEEN 1 AND 255
  ),
  expires_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  PRIMARY KEY (provider, organization_id, integration_id, delivery_id),
  FOREIGN KEY (integration_id, organization_id)
    REFERENCES public.tenant_integrations(id, organization_id) ON DELETE CASCADE
);

CREATE INDEX webhook_replay_ledger_expires_idx
  ON public.webhook_replay_ledger (expires_at);

ALTER TABLE public.tenant_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_integrations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_replay_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_replay_ledger FORCE ROW LEVEL SECURITY;

CREATE POLICY ws_internal_owner_access ON public.tenant_integrations
  TO worksphere_migrator USING (true) WITH CHECK (true);

CREATE POLICY ws_internal_owner_access ON public.webhook_replay_ledger
  TO worksphere_migrator USING (true) WITH CHECK (true);

-- Ordinary tenant management is restricted to active owners and admins.
CREATE POLICY tenant_integrations_admin_read ON public.tenant_integrations
  FOR SELECT TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(organization_id)
    AND revoked_at IS NULL
  );

CREATE POLICY tenant_integrations_admin_insert ON public.tenant_integrations
  FOR INSERT TO worksphere_app
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND created_by_user_id = worksphere_auth.current_actor_id()
    AND worksphere_auth.can_manage_current_organization(organization_id)
  );

CREATE POLICY tenant_integrations_admin_update ON public.tenant_integrations
  FOR UPDATE TO worksphere_app
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(organization_id)
    AND revoked_at IS NULL
  )
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
    AND worksphere_auth.can_manage_current_organization(organization_id)
    AND (revoked_at IS NULL OR status = 'disabled')
  );

-- Revoke all direct table privileges, then grant ONLY non-secret columns for
-- ordinary API SELECTs. Ciphertext columns stay hidden from regular reads.
REVOKE ALL PRIVILEGES ON TABLE public.tenant_integrations, public.webhook_replay_ledger
  FROM PUBLIC, worksphere_app, worksphere_authn;

GRANT SELECT (
  id, organization_id, provider, name, status, target_url, events,
  secret_fingerprint, created_by_user_id, created_at, updated_at, revoked_at
) ON TABLE public.tenant_integrations TO worksphere_app;

GRANT INSERT (
  organization_id, provider, name, status, target_url, events,
  encrypted_signing_secret, encryption_key_id, secret_fingerprint, created_by_user_id
) ON TABLE public.tenant_integrations TO worksphere_app;

GRANT UPDATE (status, updated_at, revoked_at)
  ON TABLE public.tenant_integrations TO worksphere_app;

-- Controlled delivery-time decryption context for authenticated tenant admins
CREATE FUNCTION worksphere_auth.load_tenant_webhook_delivery_secret(
  requested_organization_id uuid,
  requested_integration_id uuid
)
RETURNS TABLE (
  id uuid,
  organization_id uuid,
  provider text,
  status text,
  target_url text,
  encrypted_signing_secret bytea,
  encryption_key_id varchar
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
BEGIN
  IF requested_organization_id IS NULL OR requested_integration_id IS NULL THEN
    RETURN;
  END IF;
  IF NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::uuid
       IS DISTINCT FROM requested_organization_id OR
     NOT worksphere_auth.can_manage_current_organization(requested_organization_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT ti.id, ti.organization_id, ti.provider, ti.status, ti.target_url,
         ti.encrypted_signing_secret, ti.encryption_key_id
  FROM public.tenant_integrations AS ti
  WHERE ti.id = requested_integration_id
    AND ti.organization_id = requested_organization_id
    AND ti.revoked_at IS NULL
    AND ti.status = 'active'
  LIMIT 1;
END
$function$;

-- Scoped verification lookup for unauthenticated inbound webhook receivers.
-- Explicit integration_id resolves the exact active integration; omitting it
-- succeeds ONLY when exactly one active integration matches (failing closed
-- with ambiguous = true when multiple exist).
CREATE FUNCTION worksphere_auth.load_inbound_webhook_verification_secret(
  requested_organization_id uuid,
  requested_provider text,
  requested_integration_id uuid DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  organization_id uuid,
  provider text,
  encrypted_signing_secret bytea,
  encryption_key_id varchar,
  ambiguous boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  normalized_provider text := pg_catalog.lower(pg_catalog.btrim(requested_provider));
  first_row public.tenant_integrations%ROWTYPE;
  second_row public.tenant_integrations%ROWTYPE;
BEGIN
  IF requested_organization_id IS NULL OR normalized_provider NOT IN ('worksphere', 'github', 'slack') THEN
    RETURN;
  END IF;

  IF requested_integration_id IS NOT NULL THEN
    RETURN QUERY
    SELECT ti.id, ti.organization_id, ti.provider,
           ti.encrypted_signing_secret, ti.encryption_key_id,
           false::boolean
    FROM public.tenant_integrations AS ti
    WHERE ti.id = requested_integration_id
      AND ti.organization_id = requested_organization_id
      AND ti.revoked_at IS NULL
      AND ti.status = 'active'
      AND (
        ti.provider = normalized_provider
        OR (normalized_provider = 'worksphere' AND ti.provider = 'webhook')
      )
    LIMIT 1;
    RETURN;
  END IF;

  SELECT ti.* INTO first_row
  FROM public.tenant_integrations AS ti
  WHERE ti.organization_id = requested_organization_id
    AND ti.revoked_at IS NULL
    AND ti.status = 'active'
    AND (
      ti.provider = normalized_provider
      OR (normalized_provider = 'worksphere' AND ti.provider = 'webhook')
    )
  ORDER BY ti.created_at ASC, ti.id ASC
  LIMIT 1;

  IF first_row.id IS NULL THEN
    RETURN;
  END IF;

  SELECT ti.* INTO second_row
  FROM public.tenant_integrations AS ti
  WHERE ti.organization_id = requested_organization_id
    AND ti.revoked_at IS NULL
    AND ti.status = 'active'
    AND (
      ti.provider = normalized_provider
      OR (normalized_provider = 'worksphere' AND ti.provider = 'webhook')
    )
    AND ti.id <> first_row.id
  LIMIT 1;

  IF second_row.id IS NOT NULL THEN
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::text, NULL::bytea, NULL::varchar, true::boolean;
    RETURN;
  END IF;

  RETURN QUERY SELECT
    first_row.id,
    first_row.organization_id,
    first_row.provider,
    first_row.encrypted_signing_secret,
    first_row.encryption_key_id,
    false::boolean;
END
$function$;

-- Authoritative cross-instance replay deduplication scoped per integration
CREATE FUNCTION worksphere_auth.record_webhook_replay_delivery(
  requested_provider text,
  requested_organization_id uuid,
  requested_integration_id uuid,
  requested_delivery_id text,
  requested_ttl_seconds integer DEFAULT 300
)
RETURNS TABLE (accepted boolean, reason text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  now_ts timestamptz := pg_catalog.statement_timestamp();
  normalized_provider text := pg_catalog.lower(pg_catalog.btrim(requested_provider));
  normalized_delivery text := pg_catalog.btrim(requested_delivery_id);
  effective_ttl_seconds integer;
BEGIN
  IF normalized_provider NOT IN ('worksphere', 'github', 'slack') OR
     requested_organization_id IS NULL OR
     requested_integration_id IS NULL OR
     normalized_delivery IS NULL OR
     pg_catalog.length(normalized_delivery) < 1 OR
     pg_catalog.length(normalized_delivery) > 255 OR
     requested_ttl_seconds IS NULL OR
     requested_ttl_seconds < 1 OR
     requested_ttl_seconds > 604800 THEN
    RETURN QUERY SELECT false, 'INVALID_DELIVERY_ID'::text;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.tenant_integrations AS ti
    WHERE ti.id = requested_integration_id
      AND ti.organization_id = requested_organization_id
      AND ti.revoked_at IS NULL
      AND ti.status = 'active'
      AND (
        ti.provider = normalized_provider
        OR (normalized_provider = 'worksphere' AND ti.provider = 'webhook')
      )
  ) THEN
    RETURN QUERY SELECT false, 'INVALID_INTEGRATION'::text;
    RETURN;
  END IF;

  -- GitHub signatures omit timestamps, so enforce >= 86400s replay retention.
  effective_ttl_seconds := CASE
    WHEN normalized_provider = 'github' THEN pg_catalog.greatest(requested_ttl_seconds, 86400)
    ELSE requested_ttl_seconds
  END;

  DELETE FROM public.webhook_replay_ledger AS ledger
  WHERE ledger.provider = normalized_provider
    AND ledger.organization_id = requested_organization_id
    AND ledger.integration_id = requested_integration_id
    AND ledger.delivery_id = normalized_delivery
    AND ledger.expires_at <= now_ts;

  INSERT INTO public.webhook_replay_ledger (
    provider, organization_id, integration_id, delivery_id, expires_at
  )
  VALUES (
    normalized_provider,
    requested_organization_id,
    requested_integration_id,
    normalized_delivery,
    now_ts + pg_catalog.make_interval(secs => effective_ttl_seconds)
  )
  ON CONFLICT (provider, organization_id, integration_id, delivery_id) DO NOTHING;

  IF FOUND THEN
    RETURN QUERY SELECT true, 'RECORDED'::text;
  ELSE
    RETURN QUERY SELECT false, 'DUPLICATE_DELIVERY'::text;
  END IF;
END
$function$;

ALTER FUNCTION worksphere_auth.load_tenant_webhook_delivery_secret(uuid, uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.load_inbound_webhook_verification_secret(uuid, text, uuid) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.record_webhook_replay_delivery(text, uuid, uuid, text, integer) OWNER TO worksphere_migrator;

REVOKE ALL ON FUNCTION worksphere_auth.load_tenant_webhook_delivery_secret(uuid, uuid)
  FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.load_inbound_webhook_verification_secret(uuid, text, uuid)
  FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.record_webhook_replay_delivery(text, uuid, uuid, text, integer)
  FROM PUBLIC, worksphere_app, worksphere_authn;

GRANT EXECUTE ON FUNCTION worksphere_auth.load_tenant_webhook_delivery_secret(uuid, uuid)
  TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.load_inbound_webhook_verification_secret(uuid, text, uuid)
  TO worksphere_app;
GRANT EXECUTE ON FUNCTION worksphere_auth.record_webhook_replay_delivery(text, uuid, uuid, text, integer)
  TO worksphere_app;
