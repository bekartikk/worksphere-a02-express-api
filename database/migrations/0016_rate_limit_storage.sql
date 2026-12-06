-- PostgreSQL-backed fixed-window rate-limit storage. The owner role and schema
-- are provisioned after migrations 0001-0015 by the trusted database operator.
-- Migration DDL and the history record remain in the runner-owned transaction.

BEGIN;

DO $rate_limit_preflight$
DECLARE
  owner_role pg_catalog.pg_roles%ROWTYPE;
  migrator_role pg_catalog.pg_roles%ROWTYPE;
  membership_count integer;
BEGIN
  IF current_user <> 'worksphere_migrator' OR session_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'Migration 0016 must execute as worksphere_migrator';
  END IF;

  SELECT * INTO owner_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_rate_limit_owner';
  SELECT * INTO migrator_role FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator';
  IF owner_role.oid IS NULL OR migrator_role.oid IS NULL
     OR owner_role.rolcanlogin OR owner_role.rolsuper OR owner_role.rolbypassrls
     OR owner_role.rolcreatedb OR owner_role.rolcreaterole OR owner_role.rolinherit
     OR owner_role.rolreplication THEN
    RAISE EXCEPTION 'Provision the restricted NOLOGIN worksphere_rate_limit_owner role before migration 0016';
  END IF;
  IF pg_catalog.has_database_privilege(owner_role.oid, pg_catalog.current_database(), 'CREATE') THEN
    RAISE EXCEPTION 'worksphere_rate_limit_owner must not have database CREATE';
  END IF;
  SELECT pg_catalog.count(*) INTO membership_count
  FROM pg_catalog.pg_auth_members AS membership
  JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
  JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
  WHERE (member_role.rolname IN ('worksphere_migrator', 'worksphere_rate_limit_owner')
     OR granted_role.rolname IN ('worksphere_migrator', 'worksphere_rate_limit_owner'))
    AND NOT COALESCE(
      membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'neondb_owner')
      AND membership.grantor = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'cloud_admin')
      AND membership.admin_option
      AND NOT membership.inherit_option
      AND NOT membership.set_option
      AND granted_role.rolname = 'worksphere_migrator',
      false
    );
  IF membership_count <> 1 OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members AS membership
    WHERE membership.member = migrator_role.oid AND membership.roleid = owner_role.oid
      AND NOT membership.admin_option AND NOT membership.inherit_option AND membership.set_option
  ) THEN
    RAISE EXCEPTION 'Migration 0016 requires exactly the SET-only migrator-to-owner membership';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace AS namespace
    WHERE namespace.nspname = 'worksphere_rate_limit' AND namespace.nspowner = owner_role.oid
  ) OR NOT pg_catalog.has_schema_privilege('worksphere_migrator', 'worksphere_rate_limit', 'USAGE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_migrator', 'worksphere_rate_limit', 'CREATE')
     OR NOT pg_catalog.has_schema_privilege(owner_role.oid, 'worksphere_rate_limit', 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_rate_limit', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_rate_limit', 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_authn', 'worksphere_rate_limit', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_authn', 'worksphere_rate_limit', 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_worker', 'worksphere_rate_limit', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_worker', 'worksphere_rate_limit', 'CREATE')
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_namespace AS namespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(namespace.nspacl,
         pg_catalog.acldefault('n', namespace.nspowner))) AS privilege
       WHERE namespace.nspname = 'worksphere_rate_limit' AND privilege.grantee = 0
         AND privilege.privilege_type IN ('USAGE', 'CREATE')
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_namespace AS namespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(namespace.nspacl,
         pg_catalog.acldefault('n', namespace.nspowner))) AS privilege
       WHERE namespace.nspname = 'worksphere_rate_limit'
         AND privilege.grantee NOT IN (
           owner_role.oid, migrator_role.oid,
           (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app'),
           (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn'),
           (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_worker')
         )
     ) THEN
    RAISE EXCEPTION 'Migration 0016 requires the dedicated owner schema and temporary migrator CREATE grant';
  END IF;
  IF pg_catalog.to_regclass('worksphere_rate_limit.rate_limit_buckets') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)') IS NOT NULL
     OR pg_catalog.to_regprocedure('worksphere_rate_limit.prune_expired_rate_limits(integer)') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_class AS relation
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'worksphere_rate_limit'
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS function_record
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = function_record.pronamespace
       WHERE namespace.nspname = 'worksphere_rate_limit'
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_type AS type_record
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = type_record.typnamespace
       WHERE namespace.nspname = 'worksphere_rate_limit'
     ) THEN
    RAISE EXCEPTION 'Rate-limit schema contains unexpected pre-existing objects';
  END IF;
END
$rate_limit_preflight$;

CREATE TABLE worksphere_rate_limit.rate_limit_buckets (
  key_digest bytea NOT NULL CHECK (pg_catalog.octet_length(key_digest) = 32),
  window_seconds integer NOT NULL CHECK (window_seconds BETWEEN 1 AND 86400),
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count > 0),
  expires_at timestamptz NOT NULL,
  CONSTRAINT rate_limit_buckets_pkey PRIMARY KEY (key_digest, window_seconds),
  CONSTRAINT rate_limit_buckets_expiry_ck CHECK (expires_at > window_started_at)
);

CREATE INDEX rate_limit_buckets_expiry_idx
  ON worksphere_rate_limit.rate_limit_buckets (expires_at, key_digest);

ALTER TABLE worksphere_rate_limit.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE worksphere_rate_limit.rate_limit_buckets FORCE ROW LEVEL SECURITY;
CREATE POLICY rate_limit_owner_access
  ON worksphere_rate_limit.rate_limit_buckets
  FOR ALL TO worksphere_rate_limit_owner
  USING (true) WITH CHECK (true);

CREATE FUNCTION worksphere_rate_limit.consume_rate_limit(
  requested_key_digest bytea,
  requested_window_seconds integer,
  requested_limit integer
)
RETURNS TABLE (allowed boolean, request_count integer, resets_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, worksphere_rate_limit, pg_temp
SET row_security = on
AS $function$
DECLARE
  now_at timestamptz := pg_catalog.clock_timestamp();
  bucket_start timestamptz;
  bucket_end timestamptz;
  stored_count integer;
BEGIN
  IF requested_key_digest IS NULL OR pg_catalog.octet_length(requested_key_digest) <> 32
     OR requested_window_seconds IS NULL OR requested_window_seconds NOT BETWEEN 1 AND 86400
     OR requested_limit IS NULL OR requested_limit NOT BETWEEN 1 AND 1000000 THEN
    RAISE EXCEPTION 'Invalid rate-limit request' USING ERRCODE = '22023';
  END IF;

  bucket_start := pg_catalog.date_bin(
    pg_catalog.make_interval(secs => requested_window_seconds),
    now_at,
    '1970-01-01 00:00:00+00'::timestamptz
  );
  bucket_end := bucket_start + pg_catalog.make_interval(secs => requested_window_seconds);

  INSERT INTO worksphere_rate_limit.rate_limit_buckets AS bucket
    (key_digest, window_seconds, window_started_at, request_count, expires_at)
  VALUES (requested_key_digest, requested_window_seconds, bucket_start, 1, bucket_end)
  ON CONFLICT (key_digest, window_seconds) DO UPDATE
    SET window_started_at = EXCLUDED.window_started_at,
        request_count = CASE
          WHEN bucket.window_started_at = EXCLUDED.window_started_at
            THEN LEAST(bucket.request_count + 1, 1000001)
          ELSE 1
        END,
        expires_at = EXCLUDED.expires_at
  RETURNING bucket.request_count INTO stored_count;

  RETURN QUERY SELECT stored_count <= requested_limit, stored_count, bucket_end;
END
$function$;

CREATE FUNCTION worksphere_rate_limit.prune_expired_rate_limits(requested_batch_size integer)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, worksphere_rate_limit, pg_temp
SET row_security = on
AS $function$
DECLARE
  removed_count integer;
BEGIN
  IF requested_batch_size IS NULL OR requested_batch_size NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Invalid rate-limit cleanup batch size' USING ERRCODE = '22023';
  END IF;

  WITH expired AS (
    SELECT key_digest, window_seconds
    FROM worksphere_rate_limit.rate_limit_buckets
    WHERE expires_at <= pg_catalog.clock_timestamp()
    ORDER BY expires_at, key_digest
    LIMIT requested_batch_size
    FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM worksphere_rate_limit.rate_limit_buckets AS bucket
    USING expired
    WHERE bucket.key_digest = expired.key_digest
      AND bucket.window_seconds = expired.window_seconds
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer INTO removed_count FROM removed;
  RETURN removed_count;
END
$function$;

REVOKE ALL ON TABLE worksphere_rate_limit.rate_limit_buckets
  FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker, worksphere_migrator;
REVOKE ALL ON FUNCTION worksphere_rate_limit.consume_rate_limit(bytea,integer,integer),
  worksphere_rate_limit.prune_expired_rate_limits(integer)
  FROM PUBLIC, worksphere_app, worksphere_authn, worksphere_worker, worksphere_migrator;
GRANT EXECUTE ON FUNCTION worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)
  TO worksphere_app, worksphere_authn;
GRANT EXECUTE ON FUNCTION worksphere_rate_limit.prune_expired_rate_limits(integer)
  TO worksphere_worker;

ALTER TABLE worksphere_rate_limit.rate_limit_buckets OWNER TO worksphere_rate_limit_owner;
ALTER FUNCTION worksphere_rate_limit.consume_rate_limit(bytea,integer,integer) OWNER TO worksphere_rate_limit_owner;
ALTER FUNCTION worksphere_rate_limit.prune_expired_rate_limits(integer) OWNER TO worksphere_rate_limit_owner;

SET LOCAL ROLE worksphere_rate_limit_owner;
REVOKE CREATE ON SCHEMA worksphere_rate_limit FROM worksphere_migrator;
RESET ROLE;

DO $rate_limit_postconditions$
DECLARE
  owner_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_rate_limit_owner');
  app_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_app');
  authn_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_authn');
  worker_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_worker');
  migrator_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_migrator');
  expected_relations integer;
  expected_functions integer;
  owner_policies integer;
BEGIN
  IF current_user <> 'worksphere_migrator' OR session_user <> 'worksphere_migrator' THEN
    RAISE EXCEPTION 'Migration 0016 changed the migration identity';
  END IF;
  IF pg_catalog.has_database_privilege(owner_oid, pg_catalog.current_database(), 'CREATE') THEN
    RAISE EXCEPTION 'The rate-limit owner role must not have database CREATE';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_namespace AS namespace
       WHERE namespace.nspname = 'worksphere_rate_limit' AND namespace.nspowner = owner_oid
     ) OR pg_catalog.has_schema_privilege('worksphere_migrator', 'worksphere_rate_limit', 'CREATE')
     OR NOT pg_catalog.has_schema_privilege('worksphere_migrator', 'worksphere_rate_limit', 'USAGE')
     OR NOT pg_catalog.has_schema_privilege(app_oid, 'worksphere_rate_limit', 'USAGE')
     OR NOT pg_catalog.has_schema_privilege(authn_oid, 'worksphere_rate_limit', 'USAGE')
     OR NOT pg_catalog.has_schema_privilege(worker_oid, 'worksphere_rate_limit', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_app', 'worksphere_rate_limit', 'CREATE')
     OR pg_catalog.has_schema_privilege('worksphere_authn', 'worksphere_rate_limit', 'CREATE')
     OR pg_catalog.has_schema_privilege('worksphere_worker', 'worksphere_rate_limit', 'CREATE')
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_namespace AS namespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(namespace.nspacl,
         pg_catalog.acldefault('n', namespace.nspowner))) AS privilege
       WHERE namespace.nspname = 'worksphere_rate_limit'
         AND privilege.grantee NOT IN (owner_oid, migrator_oid, app_oid, authn_oid, worker_oid)
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_namespace AS namespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(namespace.nspacl,
         pg_catalog.acldefault('n', namespace.nspowner))) AS privilege
       WHERE namespace.nspname = 'worksphere_rate_limit'
         AND privilege.grantee = migrator_oid AND privilege.is_grantable
     ) THEN
    RAISE EXCEPTION 'Migration 0016 left an unexpected schema privilege';
  END IF;

  SELECT pg_catalog.count(*) INTO expected_relations
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'worksphere_rate_limit'
    AND relation.relname IN ('rate_limit_buckets', 'rate_limit_buckets_pkey', 'rate_limit_buckets_expiry_idx')
    AND relation.relowner = owner_oid
    AND ((relation.relname = 'rate_limit_buckets' AND relation.relkind = 'r'
          AND relation.relrowsecurity AND relation.relforcerowsecurity)
      OR (relation.relname <> 'rate_limit_buckets' AND relation.relkind = 'i'));
  IF expected_relations <> 3 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'worksphere_rate_limit'
      AND relation.relkind IN ('r', 'p', 'i', 'S', 'v', 'm', 'f')
      AND relation.relname NOT IN ('rate_limit_buckets', 'rate_limit_buckets_pkey', 'rate_limit_buckets_expiry_idx')
  ) THEN
    RAISE EXCEPTION 'Migration 0016 relation ownership or inventory is unexpected';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute AS attribute
      WHERE attribute.attrelid = pg_catalog.to_regclass('worksphere_rate_limit.rate_limit_buckets')
        AND attribute.attnum > 0 AND NOT attribute.attisdropped) <> 5
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS attribute
       WHERE attribute.attrelid = pg_catalog.to_regclass('worksphere_rate_limit.rate_limit_buckets')
         AND attribute.attnum > 0 AND NOT attribute.attisdropped
         AND NOT (
           (attribute.attname = 'key_digest' AND attribute.atttypid = 'bytea'::pg_catalog.regtype AND attribute.attnotnull)
           OR (attribute.attname = 'window_seconds' AND attribute.atttypid = 'integer'::pg_catalog.regtype AND attribute.attnotnull)
           OR (attribute.attname = 'window_started_at' AND attribute.atttypid = 'timestamp with time zone'::pg_catalog.regtype AND attribute.attnotnull)
           OR (attribute.attname = 'request_count' AND attribute.atttypid = 'integer'::pg_catalog.regtype AND attribute.attnotnull)
           OR (attribute.attname = 'expires_at' AND attribute.atttypid = 'timestamp with time zone'::pg_catalog.regtype AND attribute.attnotnull)
         )
     ) THEN
    RAISE EXCEPTION 'Migration 0016 rate-limit table column inventory is unexpected';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS constraint_record
      JOIN pg_catalog.pg_class AS relation ON relation.oid = constraint_record.conrelid
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'worksphere_rate_limit'
        AND constraint_record.conrelid = pg_catalog.to_regclass('worksphere_rate_limit.rate_limit_buckets')
        AND constraint_record.conname IN (
          'rate_limit_buckets_pkey', 'rate_limit_buckets_key_digest_check',
          'rate_limit_buckets_window_seconds_check', 'rate_limit_buckets_request_count_check',
          'rate_limit_buckets_expiry_ck'
        ) AND constraint_record.convalidated) <> 5
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_constraint AS constraint_record
       JOIN pg_catalog.pg_class AS relation ON relation.oid = constraint_record.conrelid
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'worksphere_rate_limit'
         AND constraint_record.conrelid = pg_catalog.to_regclass('worksphere_rate_limit.rate_limit_buckets')
         AND constraint_record.conname NOT IN (
           'rate_limit_buckets_pkey', 'rate_limit_buckets_key_digest_check',
           'rate_limit_buckets_window_seconds_check', 'rate_limit_buckets_request_count_check',
           'rate_limit_buckets_expiry_ck'
         )
     ) THEN
    RAISE EXCEPTION 'Migration 0016 constraint inventory is unexpected';
  END IF;

  SELECT pg_catalog.count(*) INTO owner_policies
  FROM pg_catalog.pg_policy AS policy
  JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'worksphere_rate_limit'
    AND policy.polname = 'rate_limit_owner_access' AND policy.polcmd = '*'
    AND policy.polroles = ARRAY[owner_oid]::oid[]
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) = 'true'
    AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) = 'true';
  IF owner_policies <> 1 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy AS policy
    JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'worksphere_rate_limit' AND policy.polname <> 'rate_limit_owner_access'
  ) THEN
    RAISE EXCEPTION 'Migration 0016 RLS policy inventory is unexpected';
  END IF;

  SELECT pg_catalog.count(*) INTO expected_functions
  FROM pg_catalog.pg_proc AS function_record
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = function_record.pronamespace
  WHERE namespace.nspname = 'worksphere_rate_limit'
    AND function_record.proowner = owner_oid AND function_record.prosecdef
    AND function_record.proconfig @> ARRAY[
      'search_path=pg_catalog, worksphere_rate_limit, pg_temp', 'row_security=on'
    ];
  IF expected_functions <> 2 OR (
       SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS function_record
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = function_record.pronamespace
       WHERE namespace.nspname = 'worksphere_rate_limit'
     ) <> 2
     OR pg_catalog.to_regprocedure('worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)') IS NULL
     OR pg_catalog.to_regprocedure('worksphere_rate_limit.prune_expired_rate_limits(integer)') IS NULL THEN
    RAISE EXCEPTION 'Migration 0016 function ownership or security settings are unexpected';
  END IF;

  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS function_record
       CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(function_record.proacl,
         pg_catalog.acldefault('f', function_record.proowner))) AS privilege
       WHERE function_record.oid IN (
         pg_catalog.to_regprocedure('worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)'),
         pg_catalog.to_regprocedure('worksphere_rate_limit.prune_expired_rate_limits(integer)'))
         AND (privilege.grantee = 0 OR privilege.privilege_type <> 'EXECUTE'
           OR privilege.grantee NOT IN (owner_oid, app_oid, authn_oid, worker_oid)
           OR (privilege.grantee <> owner_oid AND privilege.is_grantable))
     )
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_class AS relation
       CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(relation.relacl,
         pg_catalog.acldefault('r', relation.relowner))) AS privilege
       WHERE relation.oid = pg_catalog.to_regclass('worksphere_rate_limit.rate_limit_buckets')
         AND privilege.grantee <> owner_oid
     )
     OR pg_catalog.has_table_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'SELECT')
     OR pg_catalog.has_table_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'INSERT')
     OR pg_catalog.has_table_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'DELETE')
     OR pg_catalog.has_table_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'TRUNCATE')
     OR pg_catalog.has_table_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'SELECT')
     OR pg_catalog.has_table_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'INSERT')
     OR pg_catalog.has_table_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'DELETE')
     OR pg_catalog.has_table_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'TRUNCATE')
     OR pg_catalog.has_table_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'SELECT')
     OR pg_catalog.has_table_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'INSERT')
     OR pg_catalog.has_table_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'DELETE')
     OR pg_catalog.has_table_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'TRUNCATE')
     OR pg_catalog.has_table_privilege('worksphere_migrator', 'worksphere_rate_limit.rate_limit_buckets', 'SELECT')
     OR pg_catalog.has_table_privilege('worksphere_migrator', 'worksphere_rate_limit.rate_limit_buckets', 'INSERT')
     OR pg_catalog.has_table_privilege('worksphere_migrator', 'worksphere_rate_limit.rate_limit_buckets', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_migrator', 'worksphere_rate_limit.rate_limit_buckets', 'DELETE')
     OR pg_catalog.has_table_privilege('worksphere_migrator', 'worksphere_rate_limit.rate_limit_buckets', 'TRUNCATE')
     OR pg_catalog.has_any_column_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'SELECT')
     OR pg_catalog.has_any_column_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'INSERT')
     OR pg_catalog.has_any_column_privilege('worksphere_app', 'worksphere_rate_limit.rate_limit_buckets', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'SELECT')
     OR pg_catalog.has_any_column_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'INSERT')
     OR pg_catalog.has_any_column_privilege('worksphere_authn', 'worksphere_rate_limit.rate_limit_buckets', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'SELECT')
     OR pg_catalog.has_any_column_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'INSERT')
     OR pg_catalog.has_any_column_privilege('worksphere_worker', 'worksphere_rate_limit.rate_limit_buckets', 'UPDATE')
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_authn', 'worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_worker', 'worksphere_rate_limit.consume_rate_limit(bytea,integer,integer)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_app', 'worksphere_rate_limit.prune_expired_rate_limits(integer)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_authn', 'worksphere_rate_limit.prune_expired_rate_limits(integer)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_worker', 'worksphere_rate_limit.prune_expired_rate_limits(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Migration 0016 function or table grants are not least-privilege';
  END IF;
END
$rate_limit_postconditions$;

COMMIT;
