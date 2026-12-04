import Link from "next/link";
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
  const orgQuery = `?organizationId=${encodeURIComponent(organization.id)}`;
  return (
    <OwnerWorkspaceLayout user={user} organizations={organizations} organization={organization} isPlatformAdmin={isPlatformAdmin}>
      <p className="eyebrow">ORGANIZATION OWNER</p>
      <h1 id="workspace-title">Welcome, {user.fullName}</h1>
      <h2 className="role-workspace-heading">Organization owner overview</h2>
      <p className="workspace-intro">{organization.name} · {organization.slug}</p>
      <span className="role-badge">{roleLabel}</span>
      <WorkspaceSummaryCards organizations={organizations} selectedOrganization={organization} roleLabel={roleLabel} />

      <section className="workspace-section" aria-labelledby="owner-membership-title">
        <h3 id="owner-membership-title">Workspace modules</h3>
        <p>Your verified membership in {organization.name} is <strong>{roleLabel}</strong>.</p>
        <div className="workspace-quick-links">
          <Link className="secondary-button" href={`/workspace/projects${orgQuery}`}>Manage projects</Link>
          <Link className="secondary-button" href={`/workspace/tasks${orgQuery}`}>Manage tasks</Link>
          <Link className="secondary-button" href={`/workspace/members${orgQuery}`}>Members &amp; teams</Link>
          <Link className="secondary-button" href={`/workspace/invitations${orgQuery}`}>Invitations</Link>
          <Link className="secondary-button" href={`/workspace/reports${orgQuery}`}>Reports</Link>
        </div>
      </section>
      <section className="workspace-section" aria-labelledby="owner-controls-title">
        <h3 id="owner-controls-title">Owner settings</h3>
        <WorkspaceUnavailableNotice>
          Organization settings and ownership-transfer actions remain unavailable because their backend endpoints are not implemented yet.
        </WorkspaceUnavailableNotice>
      </section>
    </OwnerWorkspaceLayout>
  );
}
