import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { getRoleLabel } from "@/lib/workspace.mjs";
import { WorkspaceSummaryCards, WorkspaceUnavailableNotice } from "./workspace-shell";
import { MemberWorkspaceLayout } from "./workspace-layouts";

export function MemberWorkspace({ user, organizations, organization, isPlatformAdmin }: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  organization: OrganizationSummary;
  isPlatformAdmin: boolean;
}>) {
  const roleLabel = getRoleLabel(organization.role) ?? "Member";
  return (
    <MemberWorkspaceLayout user={user} organizations={organizations} organization={organization} isPlatformAdmin={isPlatformAdmin}>
      <p className="eyebrow">ORGANIZATION MEMBER</p>
      <h1 id="workspace-title">Welcome, {user.fullName}</h1>
      <h2 className="role-workspace-heading">Member overview</h2>
      <p className="workspace-intro">{organization.name} · {organization.slug}</p>
      <span className="role-badge">{roleLabel}</span>
      <WorkspaceSummaryCards organizations={organizations} selectedOrganization={organization} roleLabel={roleLabel} />

      <section className="workspace-section" aria-labelledby="member-work-title">
        <h3 id="member-work-title">Your assigned work</h3>
        <WorkspaceUnavailableNotice>
          Your assigned tasks and progress are not available yet. Task records and progress metrics are not shown here.
        </WorkspaceUnavailableNotice>
      </section>
    </MemberWorkspaceLayout>
  );
}
