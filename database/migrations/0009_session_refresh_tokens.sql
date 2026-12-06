-- Forward-only schema and least-privilege functions for refresh-token
-- persistence, atomic single-use rotation, token-family reuse detection,
-- and session-family revocation. Preserves all 0001-0008 signatures.

DO $preconditions$
DECLARE
  app_role pg_catalog.pg_roles%ROWTYPE;
  auth_role pg_catalog.pg_roles%ROWTYPE;
  migrator_role pg_catalog.pg_roles%ROWTYPE;
  rel_record record;
BEGIN
  IF pg_catalog.to_regclass('public.users') IS NULL OR
     pg_catalog.to_regclass('public.user_sessions') IS NULL OR
     pg_catalog.to_regnamespace('worksphere_auth') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.authenticate_session(bytea)') IS NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.revoke_session(bytea)') IS NULL THEN
    RAISE EXCEPTION 'Migration 0009 requires migrations 0001-0004 to be applied first';
  END IF;

  IF pg_catalog.to_regclass('public.session_refresh_tokens') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.issue_refresh_token(bytea,bytea,interval)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.rotate_refresh_token(bytea,bytea,bytea,interval)') IS NOT NULL OR
     pg_catalog.to_regprocedure('worksphere_auth.revoke_refresh_token_family(bytea)') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 0009 found an existing refresh-token artifact; refusing to adopt it';
  END IF;

  SELECT * INTO app_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app';
  SELECT * INTO auth_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn';
  SELECT * INTO migrator_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator';

  IF app_role.oid IS NULL OR auth_role.oid IS NULL OR migrator_role.oid IS NULL THEN
    RAISE EXCEPTION 'Required roles worksphere_app, worksphere_authn, and worksphere_migrator must exist';
  END IF;

  IF NOT auth_role.rolcanlogin OR auth_role.rolsuper OR auth_role.rolcreatedb OR
     auth_role.rolcreaterole OR auth_role.rolbypassrls OR auth_role.rolinherit OR auth_role.rolreplication THEN
    RAISE EXCEPTION 'worksphere_authn must be LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION';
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
    WHERE ns.nspname = 'public' AND cls.relname IN ('users', 'user_sessions')
  LOOP
    IF NOT (rel_record.relrowsecurity AND rel_record.relforcerowsecurity) THEN
      RAISE EXCEPTION 'Protected table public.% must have FORCE ROW LEVEL SECURITY enabled', rel_record.relname;
    END IF;
  END LOOP;
END
$preconditions$;

CREATE TABLE public.session_refresh_tokens (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  family_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES public.user_sessions(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL,
  parent_token_id uuid REFERENCES public.session_refresh_tokens(id) ON DELETE SET NULL,
  replaced_by_token_id uuid REFERENCES public.session_refresh_tokens(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT session_refresh_tokens_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT session_refresh_tokens_token_hash_length CHECK (pg_catalog.octet_length(token_hash) = 32),
  CONSTRAINT session_refresh_tokens_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT session_refresh_tokens_used_after_creation CHECK (
    used_at IS NULL OR used_at >= created_at
  ),
  CONSTRAINT session_refresh_tokens_revocation_after_creation CHECK (
    revoked_at IS NULL OR revoked_at >= created_at
  )
);

CREATE INDEX session_refresh_tokens_family_idx
  ON public.session_refresh_tokens (family_id);

CREATE INDEX session_refresh_tokens_session_idx
  ON public.session_refresh_tokens (session_id);

CREATE INDEX session_refresh_tokens_user_active_idx
  ON public.session_refresh_tokens (user_id, expires_at)
  WHERE revoked_at IS NULL AND used_at IS NULL;

ALTER TABLE public.session_refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.session_refresh_tokens FORCE ROW LEVEL SECURITY;

CREATE POLICY ws_internal_owner_access ON public.session_refresh_tokens
  TO worksphere_migrator USING (true) WITH CHECK (true);

REVOKE ALL PRIVILEGES ON TABLE public.session_refresh_tokens
  FROM PUBLIC, worksphere_app, worksphere_authn;

CREATE FUNCTION worksphere_auth.issue_refresh_token(
  requested_session_token_hash bytea,
  requested_refresh_token_hash bytea,
  requested_ttl interval DEFAULT interval '30 days'
)
RETURNS TABLE (family_id uuid, refresh_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  now_ts timestamptz := pg_catalog.statement_timestamp();
  target_session_id uuid;
  active_session public.user_sessions%ROWTYPE;
  generated_family_id uuid;
  computed_expiry timestamptz;
BEGIN
  IF requested_session_token_hash IS NULL OR pg_catalog.octet_length(requested_session_token_hash) <> 32 OR
     requested_refresh_token_hash IS NULL OR pg_catalog.octet_length(requested_refresh_token_hash) <> 32 OR
     requested_session_token_hash = requested_refresh_token_hash THEN
    RAISE EXCEPTION 'Invalid refresh token issuance input' USING ERRCODE = '22023';
  END IF;

  IF requested_ttl IS NULL OR requested_ttl <= interval '0 seconds' OR requested_ttl > interval '90 days' THEN
    RAISE EXCEPTION 'Refresh token TTL out of range' USING ERRCODE = '22023';
  END IF;

  -- Lock-free session discovery -> Tier 0A session advisory lock -> Tier 2 row lock
  -- (matches revoke_session so a concurrent revoke cannot miss a newly attached family).
  SELECT session_row.id INTO target_session_id
  FROM public.user_sessions AS session_row
  WHERE session_row.token_hash = requested_session_token_hash
  LIMIT 1;

  IF target_session_id IS NULL THEN
    RAISE EXCEPTION 'Active session is required before issuing a refresh token' USING ERRCODE = '28000';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('worksphere_session:' || target_session_id::text, 0)
  );

  SELECT session_row.* INTO active_session
  FROM public.user_sessions AS session_row
  WHERE session_row.id = target_session_id
    AND session_row.revoked_at IS NULL
    AND session_row.expires_at > now_ts
  FOR UPDATE;

  IF active_session.id IS NULL THEN
    RAISE EXCEPTION 'Active session is required before issuing a refresh token' USING ERRCODE = '28000';
  END IF;

  generated_family_id := pg_catalog.gen_random_uuid();
  computed_expiry := now_ts + requested_ttl;

  INSERT INTO public.session_refresh_tokens (
    family_id, user_id, session_id, token_hash, expires_at
  )
  VALUES (
    generated_family_id, active_session.user_id, active_session.id, requested_refresh_token_hash, computed_expiry
  );

  RETURN QUERY SELECT generated_family_id, computed_expiry;
END
$function$;

CREATE FUNCTION worksphere_auth.rotate_refresh_token(
  current_refresh_token_hash bytea,
  next_refresh_token_hash bytea,
  next_session_token_hash bytea,
  requested_refresh_ttl interval DEFAULT interval '30 days'
)
RETURNS TABLE (
  outcome text,
  family_id uuid,
  user_id uuid,
  email varchar,
  full_name varchar,
  user_created_at timestamptz,
  session_expires_at timestamptz,
  refresh_expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  now_ts timestamptz := pg_catalog.statement_timestamp();
  target_family_id uuid;
  target_row public.session_refresh_tokens%ROWTYPE;
  current_session public.user_sessions%ROWTYPE;
  user_row public.users%ROWTYPE;
  new_session_id uuid;
  new_session_expiry timestamptz;
  new_refresh_id uuid;
  new_refresh_expiry timestamptz;
BEGIN
  IF current_refresh_token_hash IS NULL OR pg_catalog.octet_length(current_refresh_token_hash) <> 32 OR
     next_refresh_token_hash IS NULL OR pg_catalog.octet_length(next_refresh_token_hash) <> 32 OR
     next_session_token_hash IS NULL OR pg_catalog.octet_length(next_session_token_hash) <> 32 OR
     next_refresh_token_hash = current_refresh_token_hash OR
     next_session_token_hash = next_refresh_token_hash THEN
    RAISE EXCEPTION 'Invalid refresh rotation parameters' USING ERRCODE = '22023';
  END IF;

  IF requested_refresh_ttl IS NULL OR requested_refresh_ttl <= interval '0 seconds' OR requested_refresh_ttl > interval '90 days' THEN
    RAISE EXCEPTION 'Refresh token TTL out of range' USING ERRCODE = '22023';
  END IF;

  -- Lock-free family discovery: never lock a single token row before acquiring
  -- the family-wide lock hierarchy, avoiding AB-BA deadlocks across tokens in
  -- the same family.
  SELECT srt.family_id INTO target_family_id
  FROM public.session_refresh_tokens AS srt
  WHERE srt.token_hash = current_refresh_token_hash
  LIMIT 1;

  IF target_family_id IS NULL THEN
    RETURN QUERY SELECT
      'invalid'::text, NULL::uuid, NULL::uuid, NULL::varchar, NULL::varchar,
      NULL::timestamptz, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  -- Canonical family-wide lock order across rotate, revoke_family, and revoke_session:
  -- Level 0: pg_advisory_xact_lock(family_id)
  -- Level 1: all session_refresh_tokens in family (ORDER BY id ASC FOR UPDATE)
  -- Level 2: all user_sessions in family (ORDER BY id ASC FOR UPDATE)
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('worksphere_refresh_family:' || target_family_id::text, 0)
  );

  PERFORM 1
  FROM public.session_refresh_tokens AS srt
  WHERE srt.family_id = target_family_id
  ORDER BY srt.id ASC
  FOR UPDATE;

  SELECT srt.* INTO target_row
  FROM public.session_refresh_tokens AS srt
  WHERE srt.family_id = target_family_id
    AND srt.token_hash = current_refresh_token_hash;

  IF target_row.id IS NULL THEN
    RETURN QUERY SELECT
      'invalid'::text, NULL::uuid, NULL::uuid, NULL::varchar, NULL::varchar,
      NULL::timestamptz, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  -- Replay of an already-rotated token invalidates the entire family and its
  -- sessions in this committed transaction (returning outcome without throwing
  -- so the revocation persists atomically).
  IF target_row.used_at IS NOT NULL THEN
    UPDATE public.session_refresh_tokens AS srt
    SET revoked_at = COALESCE(srt.revoked_at, now_ts)
    WHERE srt.family_id = target_row.family_id
      AND srt.revoked_at IS NULL;

    PERFORM 1
    FROM public.user_sessions AS sess
    WHERE sess.id IN (
      SELECT fam.session_id
      FROM public.session_refresh_tokens AS fam
      WHERE fam.family_id = target_row.family_id
    )
    ORDER BY sess.id ASC
    FOR UPDATE;

    UPDATE public.user_sessions AS sess
    SET revoked_at = COALESCE(sess.revoked_at, now_ts)
    WHERE sess.id IN (
      SELECT fam.session_id
      FROM public.session_refresh_tokens AS fam
      WHERE fam.family_id = target_row.family_id
    )
      AND sess.revoked_at IS NULL;

    RETURN QUERY SELECT
      'reuse_detected'::text, target_row.family_id, target_row.user_id,
      NULL::varchar, NULL::varchar, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  IF target_row.revoked_at IS NOT NULL THEN
    PERFORM 1
    FROM public.user_sessions AS sess
    WHERE sess.id IN (
      SELECT fam.session_id
      FROM public.session_refresh_tokens AS fam
      WHERE fam.family_id = target_row.family_id
    )
    ORDER BY sess.id ASC
    FOR UPDATE;

    UPDATE public.user_sessions AS sess
    SET revoked_at = COALESCE(sess.revoked_at, now_ts)
    WHERE sess.id IN (
      SELECT fam.session_id
      FROM public.session_refresh_tokens AS fam
      WHERE fam.family_id = target_row.family_id
    )
      AND sess.revoked_at IS NULL;

    RETURN QUERY SELECT
      'revoked'::text, target_row.family_id, target_row.user_id,
      NULL::varchar, NULL::varchar, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  IF target_row.expires_at <= now_ts THEN
    UPDATE public.session_refresh_tokens AS srt
    SET revoked_at = COALESCE(srt.revoked_at, now_ts)
    WHERE srt.id = target_row.id
      AND srt.revoked_at IS NULL;

    RETURN QUERY SELECT
      'expired'::text, target_row.family_id, target_row.user_id,
      NULL::varchar, NULL::varchar, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  -- All family refresh tokens (Level 1) are already locked; now lock Level 2
  -- user_sessions in canonical id order before reading current_session state.
  PERFORM 1
  FROM public.user_sessions AS sess
  WHERE sess.id IN (
    SELECT fam.session_id
    FROM public.session_refresh_tokens AS fam
    WHERE fam.family_id = target_row.family_id
  )
  ORDER BY sess.id ASC
  FOR UPDATE;

  SELECT sess.* INTO current_session
  FROM public.user_sessions AS sess
  WHERE sess.id = target_row.session_id;

  IF current_session.id IS NULL OR current_session.revoked_at IS NOT NULL THEN
    UPDATE public.session_refresh_tokens AS srt
    SET revoked_at = COALESCE(srt.revoked_at, now_ts)
    WHERE srt.family_id = target_row.family_id
      AND srt.revoked_at IS NULL;

    UPDATE public.user_sessions AS sess
    SET revoked_at = COALESCE(sess.revoked_at, now_ts)
    WHERE sess.id IN (
      SELECT fam.session_id
      FROM public.session_refresh_tokens AS fam
      WHERE fam.family_id = target_row.family_id
    )
      AND sess.revoked_at IS NULL;

    RETURN QUERY SELECT
      'revoked'::text, target_row.family_id, target_row.user_id,
      NULL::varchar, NULL::varchar, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  UPDATE public.user_sessions AS sess
  SET revoked_at = COALESCE(sess.revoked_at, now_ts)
  WHERE sess.id = target_row.session_id
    AND sess.revoked_at IS NULL;

  INSERT INTO public.user_sessions (user_id, token_hash, expires_at)
  VALUES (target_row.user_id, next_session_token_hash, now_ts + interval '7 days')
  RETURNING public.user_sessions.id, public.user_sessions.expires_at
    INTO new_session_id, new_session_expiry;

  new_refresh_expiry := now_ts + requested_refresh_ttl;

  INSERT INTO public.session_refresh_tokens (
    family_id, user_id, session_id, token_hash, parent_token_id, expires_at
  )
  VALUES (
    target_row.family_id, target_row.user_id, new_session_id,
    next_refresh_token_hash, target_row.id, new_refresh_expiry
  )
  RETURNING public.session_refresh_tokens.id INTO new_refresh_id;

  UPDATE public.session_refresh_tokens AS srt
  SET used_at = now_ts,
      replaced_by_token_id = new_refresh_id
  WHERE srt.id = target_row.id;

  SELECT usr.* INTO user_row
  FROM public.users AS usr
  WHERE usr.id = target_row.user_id;

  RETURN QUERY SELECT
    'rotated'::text,
    target_row.family_id,
    user_row.id,
    user_row.email,
    user_row.full_name,
    user_row.created_at,
    new_session_expiry,
    new_refresh_expiry;
END
$function$;

CREATE FUNCTION worksphere_auth.revoke_refresh_token_family(
  requested_refresh_token_hash bytea
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  now_ts timestamptz := pg_catalog.statement_timestamp();
  target_family_id uuid;
BEGIN
  IF requested_refresh_token_hash IS NULL OR pg_catalog.octet_length(requested_refresh_token_hash) <> 32 THEN
    RETURN false;
  END IF;

  -- Lock-free family discovery, then canonical Level 0 -> 1 -> 2 lock order.
  SELECT srt.family_id INTO target_family_id
  FROM public.session_refresh_tokens AS srt
  WHERE srt.token_hash = requested_refresh_token_hash
  LIMIT 1;

  IF target_family_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('worksphere_refresh_family:' || target_family_id::text, 0)
  );

  -- Level 1: all session_refresh_tokens in family (ORDER BY id ASC)
  PERFORM 1
  FROM public.session_refresh_tokens AS srt
  WHERE srt.family_id = target_family_id
  ORDER BY srt.id ASC
  FOR UPDATE;

  UPDATE public.session_refresh_tokens AS srt
  SET revoked_at = COALESCE(srt.revoked_at, now_ts)
  WHERE srt.family_id = target_family_id
    AND srt.revoked_at IS NULL;

  -- Level 2: all user_sessions in family (ORDER BY id ASC)
  PERFORM 1
  FROM public.user_sessions AS sess
  WHERE sess.id IN (
    SELECT fam.session_id
    FROM public.session_refresh_tokens AS fam
    WHERE fam.family_id = target_family_id
  )
  ORDER BY sess.id ASC
  FOR UPDATE;

  UPDATE public.user_sessions AS sess
  SET revoked_at = COALESCE(sess.revoked_at, now_ts)
  WHERE sess.id IN (
    SELECT fam.session_id
    FROM public.session_refresh_tokens AS fam
    WHERE fam.family_id = target_family_id
  )
    AND sess.revoked_at IS NULL;

  RETURN true;
END
$function$;

CREATE OR REPLACE FUNCTION worksphere_auth.revoke_session(requested_token_hash bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, worksphere_auth, pg_temp
SET row_security = on
AS $function$
DECLARE
  now_ts timestamptz := pg_catalog.statement_timestamp();
  target_session_id uuid;
  affected_families uuid[];
  updated_target boolean := false;
BEGIN
  -- Lock-free lookup -> Tier 0A session advisory lock -> recheck session & families ->
  -- Tier 0B family advisory lock(s) -> Tier 1 session_refresh_tokens -> Tier 2 user_sessions.
  SELECT sess.id INTO target_session_id
  FROM public.user_sessions AS sess
  WHERE sess.token_hash = requested_token_hash
  LIMIT 1;

  IF target_session_id IS NULL THEN
    RETURN false;
  END IF;

  -- Tier 0A: serialize against concurrent issue_refresh_token(target_session_id)
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('worksphere_session:' || target_session_id::text, 0)
  );

  -- Re-verify session and associated refresh-token families after acquiring Tier 0A
  IF NOT EXISTS (
    SELECT 1
    FROM public.user_sessions AS sess
    WHERE sess.id = target_session_id
  ) THEN
    RETURN false;
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(DISTINCT srt.family_id), ARRAY[]::uuid[])
    INTO affected_families
  FROM public.session_refresh_tokens AS srt
  WHERE srt.session_id = target_session_id;

  IF pg_catalog.cardinality(affected_families) > 0 THEN
    -- Tier 0B: acquire family locks in deterministic ascending lock-key order
    PERFORM pg_catalog.pg_advisory_xact_lock(ordered_locks.lock_key)
    FROM (
      SELECT DISTINCT pg_catalog.hashtextextended('worksphere_refresh_family:' || fid::text, 0) AS lock_key
      FROM pg_catalog.unnest(affected_families) AS fid
      ORDER BY 1 ASC
    ) AS ordered_locks;

    -- Tier 1: all session_refresh_tokens across affected families
    PERFORM 1
    FROM public.session_refresh_tokens AS srt
    WHERE srt.family_id = ANY(affected_families)
    ORDER BY srt.id ASC
    FOR UPDATE;

    UPDATE public.session_refresh_tokens AS srt
    SET revoked_at = COALESCE(srt.revoked_at, now_ts)
    WHERE srt.family_id = ANY(affected_families)
      AND srt.revoked_at IS NULL;

    -- Tier 2: target session + all family sessions
    PERFORM 1
    FROM public.user_sessions AS sess
    WHERE sess.id = target_session_id
       OR sess.id IN (
         SELECT fam.session_id
         FROM public.session_refresh_tokens AS fam
         WHERE fam.family_id = ANY(affected_families)
       )
    ORDER BY sess.id ASC
    FOR UPDATE;

    UPDATE public.user_sessions AS sess
    SET revoked_at = COALESCE(sess.revoked_at, now_ts)
    WHERE sess.id = target_session_id
      AND sess.revoked_at IS NULL;
    updated_target := FOUND;

    UPDATE public.user_sessions AS sess
    SET revoked_at = COALESCE(sess.revoked_at, now_ts)
    WHERE sess.id IN (
      SELECT fam.session_id
      FROM public.session_refresh_tokens AS fam
      WHERE fam.family_id = ANY(affected_families)
    )
      AND sess.revoked_at IS NULL;

    RETURN updated_target OR FOUND;
  END IF;

  -- Legacy standalone session with no refresh-token family
  PERFORM 1
  FROM public.user_sessions AS sess
  WHERE sess.id = target_session_id
  FOR UPDATE;

  UPDATE public.user_sessions AS sess
  SET revoked_at = COALESCE(sess.revoked_at, now_ts)
  WHERE sess.id = target_session_id
    AND sess.revoked_at IS NULL;

  RETURN FOUND;
END
$function$;

ALTER FUNCTION worksphere_auth.issue_refresh_token(bytea, bytea, interval) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.rotate_refresh_token(bytea, bytea, bytea, interval) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.revoke_refresh_token_family(bytea) OWNER TO worksphere_migrator;
ALTER FUNCTION worksphere_auth.revoke_session(bytea) OWNER TO worksphere_migrator;

REVOKE ALL ON FUNCTION worksphere_auth.issue_refresh_token(bytea, bytea, interval)
  FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.rotate_refresh_token(bytea, bytea, bytea, interval)
  FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.revoke_refresh_token_family(bytea)
  FROM PUBLIC, worksphere_app, worksphere_authn;
REVOKE ALL ON FUNCTION worksphere_auth.revoke_session(bytea)
  FROM PUBLIC, worksphere_app, worksphere_authn;

GRANT EXECUTE ON FUNCTION worksphere_auth.issue_refresh_token(bytea, bytea, interval)
  TO worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.rotate_refresh_token(bytea, bytea, bytea, interval)
  TO worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.revoke_refresh_token_family(bytea)
  TO worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_auth.revoke_session(bytea)
  TO worksphere_authn;
