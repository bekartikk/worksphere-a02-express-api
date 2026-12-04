import Link from "next/link";
import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { getRoleLabel } from "@/lib/workspace.mjs";
import { WorkspaceSummaryCards } from "./workspace-shell";
import { MemberWorkspaceLayout } from "./workspace-layouts";

export function MemberWorkspace({ user, organizations, organization, isPlatformAdmin }: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  organization: OrganizationSummary;
  isPlatformAdmin: boolean;
}>) {
  const roleLabel = getRoleLabel(organization.role) ?? "Member";
  const orgQuery = `?organizationId=${encodeURIComponent(organization.id)}`;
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
        <p>View projects, update the status of tasks assigned to you, and collaborate via task comments.</p>
        <div className="workspace-quick-links">
          <Link className="secondary-button" href={`/workspace/tasks${orgQuery}`}>Open my tasks</Link>
          <Link className="secondary-button" href={`/workspace/projects${orgQuery}`}>Browse projects</Link>
          <Link className="secondary-button" href={`/workspace/teams${orgQuery}`}>View teams</Link>
        </div>
      </section>
    </MemberWorkspaceLayout>
  );
}
