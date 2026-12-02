import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { getRoleLabel } from "@/lib/workspace.mjs";
import { WorkspaceSummaryCards, WorkspaceUnavailableNotice } from "./workspace-shell";
import { OwnerWorkspaceLayout } from "./workspace-layouts";

export function OwnerWorkspace({ user, organizations, organization, isPlatformAdmin }: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  organization: OrganizationSummary;
  isPlatformAdmin: boolean;
}>) {
  const roleLabel = getRoleLabel(organization.role) ?? "Owner";
  return (
    <OwnerWorkspaceLayout user={user} organizations={organizations} organization={organization} isPlatformAdmin={isPlatformAdmin}>
      <p className="eyebrow">ORGANIZATION OWNER</p>
      <h1 id="workspace-title">Welcome, {user.fullName}</h1>
      <h2 className="role-workspace-heading">Organization owner overview</h2>
      <p className="workspace-intro">{organization.name} · {organization.slug}</p>
      <span className="role-badge">{roleLabel}</span>
      <WorkspaceSummaryCards organizations={organizations} selectedOrganization={organization} roleLabel={roleLabel} />

      <section className="workspace-section" aria-labelledby="owner-membership-title">
        <h3 id="owner-membership-title">Membership overview</h3>
        <p>Your verified membership in {organization.name} is <strong>{roleLabel}</strong>.</p>
        <WorkspaceUnavailableNotice>
          A member directory and membership-management API are not available yet. No other member records are shown.
        </WorkspaceUnavailableNotice>
      </section>
      <section className="workspace-section" aria-labelledby="owner-controls-title">
        <h3 id="owner-controls-title">Owner controls</h3>
        <WorkspaceUnavailableNotice>
          Organization settings and ownership-management actions are unavailable until their backend endpoints exist.
        </WorkspaceUnavailableNotice>
      </section>
    </OwnerWorkspaceLayout>
  );
}
