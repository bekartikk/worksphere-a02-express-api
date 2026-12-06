-- Secure worker access to the task notification outbox.
-- worksphere_worker must be provisioned separately as an isolated LOGIN,
-- NOINHERIT, NOSUPERUSER, NOBYPASSRLS role. This migration does not create roles.
-- Recovery is forward-only: stop workers, revoke function EXECUTE if needed,
-- allow outstanding leases to expire, then apply a corrective migration.

DO $preflight$
DECLARE
  worker_role pg_catalog.pg_roles%ROWTYPE;
  migrator_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  IF current_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'migration 0010 must run as worksphere_migrator';
  END IF;

  SELECT * INTO worker_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'worksphere_worker';
  SELECT * INTO migrator_role
  FROM pg_catalog.pg_roles
  WHERE rolname = 'worksphere_migrator';

  IF worker_role.oid IS NULL OR migrator_role.oid IS NULL THEN
    RAISE EXCEPTION 'Provision worksphere_worker and worksphere_migrator before migration 0010';
  END IF;
  IF NOT worker_role.rolcanlogin OR worker_role.rolsuper OR worker_role.rolcreatedb OR
     worker_role.rolcreaterole OR worker_role.rolbypassrls OR worker_role.rolinherit OR
     worker_role.rolreplication THEN
    RAISE EXCEPTION 'worksphere_worker must be LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members AS membership
    WHERE (membership.member = worker_role.oid OR membership.roleid = worker_role.oid)
      AND NOT COALESCE(
        membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'neondb_owner')
        AND membership.grantor = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'cloud_admin')
        AND membership.admin_option
        AND NOT membership.inherit_option
        AND NOT membership.set_option
        AND membership.roleid = worker_role.oid,
        false
      )
  ) THEN
    RAISE EXCEPTION 'worksphere_worker must not have or grant role memberships';
  END IF;
  IF NOT pg_catalog.has_database_privilege(worker_role.oid, pg_catalog.current_database(), 'CONNECT') OR
     pg_catalog.has_database_privilege(worker_role.oid, pg_catalog.current_database(), 'CREATE') OR
     pg_catalog.has_database_privilege(worker_role.oid, pg_catalog.current_database(), 'TEMPORARY') OR
     NOT pg_catalog.has_schema_privilege(worker_role.oid, 'public', 'USAGE') OR
     pg_catalog.has_schema_privilege(worker_role.oid, 'public', 'CREATE') OR
     EXISTS (
       SELECT 1
       FROM pg_catalog.pg_namespace AS namespace
       WHERE namespace.nspname <> 'public'
         AND namespace.nspname <> 'information_schema'
         AND namespace.nspname !~ '^pg_'
         AND (
           pg_catalog.has_schema_privilege(worker_role.oid, namespace.oid, 'USAGE') OR
           pg_catalog.has_schema_privilege(worker_role.oid, namespace.oid, 'CREATE')
         )
     ) OR
     NOT pg_catalog.has_schema_privilege(migrator_role.oid, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'worker requires database CONNECT and public USAGE only, with no CREATE or other application-schema privileges; migrator requires public CREATE';
  END IF;
  -- The worker role is provisioned out of band. Reject stale direct grants and
  -- ownership before granting it only the outbox function execution rights below.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    LEFT JOIN LATERAL pg_catalog.aclexplode(relation.relacl) AS acl ON true
    WHERE namespace.nspname <> 'information_schema'
      AND namespace.nspname !~ '^pg_'
      AND relation.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND (
        relation.relowner = worker_role.oid
        OR acl.grantee = worker_role.oid
      )
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = routine.pronamespace
    LEFT JOIN LATERAL pg_catalog.aclexplode(routine.proacl) AS acl ON true
    WHERE namespace.nspname <> 'information_schema'
      AND namespace.nspname !~ '^pg_'
      AND (
        routine.proowner = worker_role.oid
        OR acl.grantee = worker_role.oid
      )
  ) THEN
    RAISE EXCEPTION 'worksphere_worker must not own or have direct privileges on non-system tables, sequences, or functions';
  END IF;
  -- PUBLIC has no table or sequence privileges for the worker. Ordinary
  -- PostgreSQL function EXECUTE defaults remain intact; PUBLIC access to
  -- SECURITY DEFINER functions in schemas the worker can use is rejected.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(
        relation.relacl,
        pg_catalog.acldefault(
          CASE WHEN relation.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END,
          relation.relowner
        )
      )
    ) AS acl
    WHERE namespace.nspname <> 'information_schema'
      AND namespace.nspname !~ '^pg_'
      AND pg_catalog.has_schema_privilege(worker_role.oid, namespace.oid, 'USAGE')
      AND relation.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND acl.grantee = 0
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS routine
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = routine.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
    ) AS acl
    WHERE namespace.nspname <> 'information_schema'
      AND namespace.nspname !~ '^pg_'
      AND pg_catalog.has_schema_privilege(worker_role.oid, namespace.oid, 'USAGE')
      AND routine.prosecdef
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'PUBLIC must not grant table or sequence access, or EXECUTE on accessible SECURITY DEFINER functions to worksphere_worker';
  END IF;
  -- Column ACLs are separate from relation ACLs; NULL attacl has no grants.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS column_acl
    JOIN pg_catalog.pg_class AS relation ON relation.oid = column_acl.attrelid
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(column_acl.attacl) AS acl
    WHERE namespace.nspname <> 'information_schema'
      AND namespace.nspname !~ '^pg_'
      AND pg_catalog.has_schema_privilege(worker_role.oid, namespace.oid, 'USAGE')
      AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND column_acl.attnum > 0
      AND NOT column_acl.attisdropped
      AND acl.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
      AND (acl.grantee = worker_role.oid OR acl.grantee = 0)
  ) THEN
    RAISE EXCEPTION 'worksphere_worker must not receive direct or PUBLIC column privileges on accessible non-system tables';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname = 'notification_outbox'
      AND relation.relkind = 'r'
      AND relation.relowner = migrator_role.oid
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'migration 0010 requires migrator-owned notification_outbox with FORCE RLS';
  END IF;
END
$preflight$;

ALTER TABLE public.notification_outbox
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 5
    CHECK (max_attempts BETWEEN 1 AND 100),
  ADD COLUMN claim_token uuid,
  ADD COLUMN dead_lettered_at timestamptz,
  ADD COLUMN forwarded_job_id text
    CHECK (forwarded_job_id IS NULL OR pg_catalog.length(forwarded_job_id) BETWEEN 1 AND 255),
  ADD CONSTRAINT outbox_terminal_state_check
    CHECK (NOT (delivered_at IS NOT NULL AND dead_lettered_at IS NOT NULL));

CREATE INDEX outbox_worker_ready_idx
  ON public.notification_outbox (available_at, id)
  WHERE delivered_at IS NULL AND dead_lettered_at IS NULL;

CREATE FUNCTION public.claim_notification_outbox(requested_limit integer, requested_lease_seconds integer)
RETURNS SETOF public.notification_outbox
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 500 OR
     requested_lease_seconds IS NULL OR requested_lease_seconds < 5 OR requested_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'Outbox claim bounds are invalid' USING ERRCODE = '22023';
  END IF;

  UPDATE public.notification_outbox
  SET dead_lettered_at = pg_catalog.statement_timestamp(),
      claimed_until = NULL,
      claim_token = NULL,
      last_error_code = COALESCE(last_error_code, 'LEASE_EXPIRED')
  WHERE delivered_at IS NULL
    AND dead_lettered_at IS NULL
    AND claimed_until <= pg_catalog.statement_timestamp()
    AND attempt_count >= max_attempts;

  RETURN QUERY
  WITH candidates AS (
    SELECT outbox.id
    FROM public.notification_outbox AS outbox
    WHERE outbox.delivered_at IS NULL
      AND outbox.dead_lettered_at IS NULL
      AND outbox.available_at <= pg_catalog.statement_timestamp()
      AND (outbox.claimed_until IS NULL OR outbox.claimed_until <= pg_catalog.statement_timestamp())
      AND outbox.attempt_count < outbox.max_attempts
    ORDER BY outbox.available_at, outbox.id
    LIMIT requested_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.notification_outbox AS outbox
  SET claimed_until = pg_catalog.statement_timestamp() +
        pg_catalog.make_interval(secs => requested_lease_seconds),
      claim_token = public.gen_random_uuid(),
      attempt_count = outbox.attempt_count + 1
  FROM candidates
  WHERE outbox.id = candidates.id
  RETURNING outbox.*;
END
$function$;

CREATE FUNCTION public.mark_outbox_delivered(
  requested_id uuid,
  requested_claim_token uuid,
  requested_job_id text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  IF requested_job_id IS NULL OR pg_catalog.length(pg_catalog.btrim(requested_job_id)) NOT BETWEEN 1 AND 255 OR
     requested_job_id ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Forwarded job identifier is invalid' USING ERRCODE = '22023';
  END IF;

  UPDATE public.notification_outbox
  SET delivered_at = pg_catalog.statement_timestamp(),
      claimed_until = NULL,
      claim_token = NULL,
      forwarded_job_id = pg_catalog.btrim(requested_job_id),
      last_error_code = NULL
  WHERE id = requested_id
    AND claim_token = requested_claim_token
    AND claimed_until > pg_catalog.statement_timestamp()
    AND delivered_at IS NULL
    AND dead_lettered_at IS NULL;
  RETURN FOUND;
END
$function$;

CREATE FUNCTION public.mark_outbox_retry(
  requested_id uuid,
  requested_claim_token uuid,
  requested_error_code text,
  requested_delay_ms bigint
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
DECLARE
  outbox_row public.notification_outbox%ROWTYPE;
  safe_error_code text;
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  IF requested_delay_ms IS NULL OR requested_delay_ms < 0 OR requested_delay_ms > 86400000 THEN
    RAISE EXCEPTION 'Outbox retry delay is invalid' USING ERRCODE = '22023';
  END IF;
  safe_error_code := CASE
    WHEN requested_error_code ~ '^[A-Z0-9_]{2,64}$' THEN requested_error_code
    ELSE 'OUTBOX_PROCESSING_FAILED'
  END;

  SELECT * INTO outbox_row
  FROM public.notification_outbox
  WHERE id = requested_id
    AND claim_token = requested_claim_token
    AND claimed_until > pg_catalog.statement_timestamp()
    AND delivered_at IS NULL
    AND dead_lettered_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'claim_lost';
  END IF;

  IF outbox_row.attempt_count >= outbox_row.max_attempts THEN
    UPDATE public.notification_outbox
    SET dead_lettered_at = pg_catalog.statement_timestamp(),
        claimed_until = NULL,
        claim_token = NULL,
        last_error_code = safe_error_code
    WHERE id = requested_id;
    RETURN 'dead_lettered';
  END IF;

  UPDATE public.notification_outbox
  SET available_at = pg_catalog.statement_timestamp() +
        pg_catalog.make_interval(secs => requested_delay_ms::double precision / 1000.0),
      claimed_until = NULL,
      claim_token = NULL,
      last_error_code = safe_error_code
  WHERE id = requested_id;
  RETURN 'retry_scheduled';
END
$function$;

CREATE FUNCTION public.mark_outbox_dead_letter(
  requested_id uuid,
  requested_claim_token uuid,
  requested_error_code text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
DECLARE
  safe_error_code text;
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  safe_error_code := CASE
    WHEN requested_error_code ~ '^[A-Z0-9_]{2,64}$' THEN requested_error_code
    ELSE 'OUTBOX_PROCESSING_FAILED'
  END;

  UPDATE public.notification_outbox
  SET dead_lettered_at = pg_catalog.statement_timestamp(),
      claimed_until = NULL,
      claim_token = NULL,
      last_error_code = safe_error_code
  WHERE id = requested_id
    AND claim_token = requested_claim_token
    AND claimed_until > pg_catalog.statement_timestamp()
    AND delivered_at IS NULL
    AND dead_lettered_at IS NULL;
  RETURN FOUND;
END
$function$;

CREATE FUNCTION public.mark_outbox_ack_error(
  requested_id uuid,
  requested_claim_token uuid,
  requested_job_id text,
  requested_error_code text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
DECLARE
  safe_error_code text;
BEGIN
  IF session_user <> 'worksphere_worker' THEN
    RAISE EXCEPTION 'worksphere_worker is required' USING ERRCODE = '42501';
  END IF;
  safe_error_code := CASE
    WHEN requested_error_code ~ '^[A-Z0-9_]{2,64}$' THEN requested_error_code
    ELSE 'OUTBOX_ACK_FAILED'
  END;

  UPDATE public.notification_outbox
  SET forwarded_job_id = CASE
        WHEN requested_job_id IS NOT NULL
          AND pg_catalog.length(pg_catalog.btrim(requested_job_id)) BETWEEN 1 AND 255
          AND requested_job_id !~ '[[:cntrl:]]'
          THEN pg_catalog.btrim(requested_job_id)
        ELSE forwarded_job_id
      END,
      last_error_code = safe_error_code
  WHERE id = requested_id
    AND claim_token = requested_claim_token
    AND claimed_until > pg_catalog.statement_timestamp()
    AND delivered_at IS NULL
    AND dead_lettered_at IS NULL;
  RETURN FOUND;
END
$function$;

ALTER FUNCTION public.claim_notification_outbox(integer, integer) OWNER TO worksphere_migrator;
ALTER FUNCTION public.mark_outbox_delivered(uuid, uuid, text) OWNER TO worksphere_migrator;
ALTER FUNCTION public.mark_outbox_retry(uuid, uuid, text, bigint) OWNER TO worksphere_migrator;
ALTER FUNCTION public.mark_outbox_dead_letter(uuid, uuid, text) OWNER TO worksphere_migrator;
ALTER FUNCTION public.mark_outbox_ack_error(uuid, uuid, text, text) OWNER TO worksphere_migrator;

REVOKE ALL ON TABLE public.notification_outbox
  FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker;
REVOKE ALL ON FUNCTION public.claim_notification_outbox(integer, integer),
  public.mark_outbox_delivered(uuid, uuid, text),
  public.mark_outbox_retry(uuid, uuid, text, bigint),
  public.mark_outbox_dead_letter(uuid, uuid, text),
  public.mark_outbox_ack_error(uuid, uuid, text, text)
  FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker;
GRANT USAGE ON SCHEMA public TO worksphere_worker;
GRANT EXECUTE ON FUNCTION public.claim_notification_outbox(integer, integer),
  public.mark_outbox_delivered(uuid, uuid, text),
  public.mark_outbox_retry(uuid, uuid, text, bigint),
  public.mark_outbox_dead_letter(uuid, uuid, text),
  public.mark_outbox_ack_error(uuid, uuid, text, text)
  TO worksphere_worker;
