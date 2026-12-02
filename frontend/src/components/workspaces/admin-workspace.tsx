import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { getRoleLabel } from "@/lib/workspace.mjs";
import { WorkspaceSummaryCards, WorkspaceUnavailableNotice } from "./workspace-shell";
import { OrganizationAdminWorkspaceLayout } from "./workspace-layouts";

export function OrganizationAdminWorkspace({ user, organizations, organization, isPlatformAdmin }: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  organization: OrganizationSummary;
  isPlatformAdmin: boolean;
}>) {
  const roleLabel = getRoleLabel(organization.role) ?? "Organization Admin";
  return (
    <OrganizationAdminWorkspaceLayout user={user} organizations={organizations} organization={organization} isPlatformAdmin={isPlatformAdmin}>
      <p className="eyebrow">ORGANIZATION ADMIN</p>
      <h1 id="workspace-title">Welcome, {user.fullName}</h1>
      <h2 className="role-workspace-heading">Organization admin overview</h2>
      <p className="workspace-intro">{organization.name} · {organization.slug}</p>
      <span className="role-badge">{roleLabel}</span>
      <WorkspaceSummaryCards organizations={organizations} selectedOrganization={organization} roleLabel={roleLabel} />

      <section className="workspace-section" aria-labelledby="admin-tools-title">
        <h3 id="admin-tools-title">Organization administration</h3>
        <p>Your verified organization role is <strong>{roleLabel}</strong>.</p>
        <WorkspaceUnavailableNotice>
          Member, invitation, and organization-settings operations are unavailable until the corresponding backend endpoints exist.
        </WorkspaceUnavailableNotice>
      </section>
    </OrganizationAdminWorkspaceLayout>
  );
}
