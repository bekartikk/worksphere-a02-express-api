-- Corrected tenant membership access policy.
-- Organizations are discovered through the authenticated user's memberships.
-- The API must set app.current_user_id from the verified JWT subject and must
-- verify organization membership before setting app.current_organization_id.
-- Use a restricted, non-superuser application database role.

BEGIN;

DROP POLICY IF EXISTS organizations_tenant_isolation ON organizations;
ALTER TABLE organizations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE organizations DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memberships_tenant_isolation ON organization_memberships;

CREATE POLICY memberships_read_scope
  ON organization_memberships
  FOR SELECT
  USING (
    user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    OR organization_id =
      NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  );

CREATE POLICY memberships_insert_scope
  ON organization_memberships
  FOR INSERT
  WITH CHECK (
    user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    OR organization_id =
      NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  );

CREATE POLICY memberships_update_scope
  ON organization_memberships
  FOR UPDATE
  USING (
    organization_id =
      NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  )
  WITH CHECK (
    organization_id =
      NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  );

CREATE POLICY memberships_delete_scope
  ON organization_memberships
  FOR DELETE
  USING (
    organization_id =
      NULLIF(current_setting('app.current_organization_id', true), '')::uuid
  );

COMMIT;
