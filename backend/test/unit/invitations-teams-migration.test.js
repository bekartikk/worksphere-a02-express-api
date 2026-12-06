import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const migrationPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations/0007_organization_invitations_and_teams.sql");
const fixMigrationPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations/0008_fix_accept_invitation_returning.sql");

test("migration 0007 adds invitation and team tables with forced tenant RLS", async () => {
  const sql = await readFile(migrationPath, "utf8");
  for (const relation of ["organization_invitations", "teams", "team_memberships"]) {
    assert.match(sql, new RegExp("CREATE TABLE public\\." + relation + "\\b", "i"));
    assert.match(sql, new RegExp("ALTER TABLE public\\." + relation + " ENABLE ROW LEVEL SECURITY", "i"));
    assert.match(sql, new RegExp("ALTER TABLE public\\." + relation + " FORCE ROW LEVEL SECURITY", "i"));
    assert.match(sql, new RegExp("CREATE POLICY ws_internal_owner_access ON public\\." + relation + " TO worksphere_migrator", "i"));
  }
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(sql, /\n\s*COMMIT\s*;\s*$/i);
  assert.doesNotMatch(sql, /DROP\s+(TABLE|SCHEMA|ROLE)/i);
  assert.doesNotMatch(sql, /,\s*\);/, "table definitions must not contain trailing-constraint commas");
  assert.match(sql, /organization_invitations_manager_read[\s\S]*?can_manage_organization_invitations\(organization_id, invited_role\)/i);
  assert.doesNotMatch(sql, /GRANT UPDATE \(name, description, updated_at\)/i);
});

test("migration 0007 stores only token digests and keeps membership writes behind a narrow function", async () => {
  const sql = await readFile(migrationPath, "utf8");
  assert.match(sql, /token_digest\s+bytea\s+NOT NULL/i);
  assert.match(sql, /octet_length\(token_digest\)\s*=\s*32/i);
  assert.doesNotMatch(sql, /raw_token|token_value|invitation_token\s+text/i);
  assert.match(sql, /CREATE FUNCTION worksphere_auth\.accept_organization_invitation\(requested_token_digest bytea\)/i);
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path\s*=\s*pg_catalog/i);
  assert.match(sql, /worksphere_auth\.current_actor_id\(\)/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION worksphere_auth\.accept_organization_invitation/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION worksphere_auth\.accept_organization_invitation\(bytea\) TO worksphere_app/i);
  assert.doesNotMatch(sql, /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)[^;]*organization_memberships[^;]*worksphere_app/i);
});

test("migration 0007 limits invitations and team changes to tenant managers and preflights security state", async () => {
  const sql = await readFile(migrationPath, "utf8");
  assert.match(sql, /worksphere_app.*worksphere_authn.*worksphere_migrator/s);
  assert.match(sql, /pg_catalog\.pg_auth_members/);
  assert.match(sql, /relrowsecurity\s+AND\s+relation\.relforcerowsecurity/i);
  assert.match(sql, /function_record\.prosecdef[\s\S]*row_security=on/i);
  assert.match(sql, /unexpected.*polic/i);
  assert.match(sql, /can_manage_organization_teams/i);
  assert.match(sql, /invited_role/i);
  assert.match(sql, /team_role\s+IN\s*\('lead',\s*'member'\)/i);
  assert.match(sql, /REFERENCES public\.organization_memberships\(organization_id, user_id\)/i);
  assert.match(sql, /ON DELETE RESTRICT/i);
});

test("Express mounts the organization invitations, teams, roster, and authenticated acceptance routes", async () => {
  const appPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/app.js");
  const app = await readFile(appPath, "utf8");
  assert.match(app, /\/api\/v1\/organizations\/:organizationId\/invitations/);
  assert.match(app, /\/api\/v1\/organizations\/:organizationId\/teams/);
  assert.match(app, /\/api\/v1\/organizations\/:organizationId\/members/);
  assert.match(app, /\/api\/v1\/invitations/);
});

test("migration 0008 qualifies joined_at in accept_organization_invitation RETURNING and preserves security", async () => {
  const sql = await readFile(fixMigrationPath, "utf8");
  assert.doesNotMatch(sql, /^\s*BEGIN\s*;/i);
  assert.doesNotMatch(sql, /\n\s*COMMIT\s*;\s*$/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION worksphere_auth\.accept_organization_invitation\(requested_token_digest bytea\)/i);
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path\s*=\s*pg_catalog, public, worksphere_auth, pg_temp/i);
  assert.match(sql, /SET row_security\s*=\s*on/i);
  assert.match(sql, /RETURNING public\.organization_memberships\.joined_at INTO inserted_joined_at;/i);
  assert.doesNotMatch(sql, /RETURNING\s+joined_at\s+INTO/i);
  assert.match(sql, /ALTER FUNCTION worksphere_auth\.accept_organization_invitation\(bytea\) OWNER TO worksphere_migrator/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION worksphere_auth\.accept_organization_invitation\(bytea\) FROM PUBLIC, worksphere_app, worksphere_authn/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION worksphere_auth\.accept_organization_invitation\(bytea\) TO worksphere_app/i);
  assert.doesNotMatch(sql, /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)[^;]*organization_memberships[^;]*worksphere_app/i);
});