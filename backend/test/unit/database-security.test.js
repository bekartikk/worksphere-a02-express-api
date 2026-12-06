import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const migration = await readFile(path.resolve(here, "../../../database/migrations/0004_secure_runtime_access.sql"), "utf8");

test("forward migration validates a non-owner, non-bypass runtime role", () => {
  assert.match(migration, /rolcanlogin/);
  assert.match(migration, /rolsuper/);
  assert.match(migration, /rolcreatedb/);
  assert.match(migration, /rolcreaterole/);
  assert.match(migration, /rolbypassrls/);
  assert.match(migration, /rolinherit/);
  assert.match(migration, /rolreplication/);
  assert.match(migration, /has_database_privilege\(runtime_role\.oid, pg_catalog\.current_database\(\), 'CREATE'\)/);
  assert.match(migration, /has_database_privilege\(auth_role\.oid, pg_catalog\.current_database\(\), 'CREATE'\)/);
  assert.match(migration, /has_database_privilege\(runtime_role\.oid, pg_catalog\.current_database\(\), 'CONNECT'\)/);
  assert.match(migration, /has_schema_privilege\(runtime_role\.oid, 'public', 'CREATE'\)/);
  assert.match(migration, /must not own WorkSphere tables or schemas/);
  assert.match(migration, /must not have role memberships/);
});

test("all four tables force RLS and direct runtime table privileges are revoked", () => {
  for (const table of ["organizations", "users", "organization_memberships", "user_sessions"]) {
    assert.match(migration, new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(migration, new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY`));
  }
  assert.match(migration, /REVOKE ALL PRIVILEGES ON TABLE[\s\S]*FROM PUBLIC, worksphere_app, worksphere_authn/);
  assert.doesNotMatch(migration, /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)[\s\S]{0,120}ON\s+(?:TABLE\s+)?public\.(?:users|organization_memberships|user_sessions)[\s\S]{0,80}TO\s+worksphere_app/i);
  assert.match(migration, /GRANT SELECT ON TABLE public\.organizations TO worksphere_app/);
  assert.match(migration, /GRANT SELECT \(id, email, full_name, email_verified_at, created_at, updated_at\)[\s\S]*ON TABLE public\.users TO worksphere_app/);
});

test("session identity derives from an active token digest, not user or tenant GUCs", () => {
  assert.match(migration, /app\.current_session_token_hash/);
  assert.match(migration, /pg_catalog\.decode\(token_hex, 'hex'\)/);
  assert.match(migration, /session\.revoked_at IS NULL/);
  assert.match(migration, /session\.expires_at > pg_catalog\.statement_timestamp\(\)/);
  assert.doesNotMatch(migration, /current_setting\('app\.current_user_id'/);
  assert.match(migration, /worksphere_auth\.is_current_member/);
});

test("security definer functions pin search_path and PUBLIC cannot execute them", () => {
  const definerFunctions = migration.match(/SECURITY DEFINER[\s\S]*?SET search_path = pg_catalog, public/g) ?? [];
  assert.equal(definerFunctions.length, 8);
  assert.match(migration, /REVOKE ALL ON ALL FUNCTIONS IN SCHEMA worksphere_auth FROM PUBLIC/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION worksphere_auth\.authenticate_session\(bytea\) TO worksphere_app, worksphere_authn/);
  assert.match(migration, /ALTER FUNCTION worksphere_auth\.create_login_session_ticket\([\s\S]*?OWNER TO worksphere_migrator/);
  assert.match(migration, /SET row_security = on/);
});

test("authentication session creation requires a one-use HMAC-SHA-256 ticket", () => {
  assert.match(migration, /public\.hmac\(pg_catalog\.convert_to\(ticket_payload, 'UTF8'\), signing_key, 'sha256'\)/);
  assert.match(migration, /FOR byte_index IN 0\.\.31 LOOP/);
  assert.match(migration, /login_ticket_nonces/);
  assert.match(migration, /ON CONFLICT \(nonce_hash\) DO NOTHING/);
  assert.match(migration, /ticket_expires_epoch_ms[\s\S]*interval '30 seconds'/);
  assert.match(migration, /requested_audience IS DISTINCT FROM configured_audience/);
  assert.match(migration, /configured_database_identity IS DISTINCT FROM pg_catalog\.current_database\(\)/);
  assert.match(migration, /configured_environment_id/);
  assert.match(migration, /requested_audience \|\| E'\\n' \|\|/);
  assert.match(migration, /CREATE TABLE worksphere_auth\.login_ticket_keys/);
  assert.match(migration, /environment_id text NOT NULL/);
  assert.match(migration, /database_identity text NOT NULL/);
  assert.match(migration, /audience = 'worksphere:' \|\| environment_id \|\| ':' \|\| database_identity/);
  assert.match(migration, /CREATE POLICY ws_internal_owner_access ON worksphere_auth\.login_ticket_keys TO worksphere_migrator/);
  assert.match(migration, /ALTER TABLE worksphere_auth\.login_ticket_keys FORCE ROW LEVEL SECURITY/);
});

test("runtime and authn capabilities are separated and no runtime login function can mint arbitrary sessions", () => {
  assert.match(migration, /worksphere_authn must be LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION/);
  assert.match(migration, /membership\.member IN \(runtime_role\.oid, auth_role\.oid, migrator_role\.oid\)/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION worksphere_auth\.lookup_user_for_login\(text\) TO worksphere_authn/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION worksphere_auth\.create_login_session_ticket\([\s\S]*?TO worksphere_authn/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION worksphere_auth\.revoke_session\(bytea\) TO worksphere_authn/);
  assert.doesNotMatch(migration, /GRANT EXECUTE ON FUNCTION worksphere_auth\.(?:lookup_user_for_login|register_user|create_login_session_ticket|revoke_session)[\s\S]{0,180}TO worksphere_app/);
  assert.match(migration, /Unexpected RLS policy exists on a protected WorkSphere table/);
  assert.match(migration, /REVOKE ALL PRIVILEGES ON SCHEMA worksphere_meta FROM PUBLIC, worksphere_app, worksphere_authn/);
  assert.doesNotMatch(migration, /REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public/);
  assert.doesNotMatch(migration, /ALTER DEFAULT PRIVILEGES[^;]*IN SCHEMA public[\s\S]*REVOKE ALL ON SEQUENCES/);
  assert.match(migration, /worksphere_auth.login_ticket_keys,\s*worksphere_auth.login_ticket_nonces FROM PUBLIC, worksphere_app, worksphere_authn/);
  for (const functionName of ["lookup_user_for_login", "register_user", "create_login_session_ticket", "revoke_session"]) {
    const grant = migration.split("\n").find((line) => line.startsWith(`GRANT EXECUTE ON FUNCTION worksphere_auth.${functionName}`));
    assert.ok(grant, `${functionName} must have an explicit grant`);
    assert.match(grant, /TO worksphere_authn;?$/);
    assert.doesNotMatch(grant, /worksphere_app/);
  }
});

test("unexpected protected-table RLS policies are rejected before schema or grant changes", () => {
  const checkPosition = migration.indexOf("Unexpected RLS policy exists on a protected WorkSphere table");
  const schemaPosition = migration.indexOf("CREATE SCHEMA worksphere_auth");
  const grantPosition = migration.indexOf("GRANT EXECUTE ON FUNCTION");
  assert.ok(checkPosition > -1 && checkPosition < schemaPosition);
  assert.ok(schemaPosition < grantPosition);
  assert.match(migration, /p\.tablename IN \('organizations', 'users', 'organization_memberships', 'user_sessions'\)/);
});

test("membership insert, update, and delete are not granted to the runtime role", () => {
  assert.doesNotMatch(migration, /CREATE POLICY[\s\S]{0,200}ON public\.organization_memberships[\s\S]{0,100}FOR (?:INSERT|UPDATE|DELETE) TO worksphere_app/i);
  assert.match(migration, /memberships_self_or_member_read/);
});
