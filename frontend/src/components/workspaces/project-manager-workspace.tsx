import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { getRoleLabel } from "@/lib/workspace.mjs";
import { WorkspaceSummaryCards, WorkspaceUnavailableNotice } from "./workspace-shell";
import { ProjectManagerWorkspaceLayout } from "./workspace-layouts";

export function ProjectManagerWorkspace({ user, organizations, organization, isPlatformAdmin }: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  organization: OrganizationSummary;
  isPlatformAdmin: boolean;
}>) {
  const roleLabel = getRoleLabel(organization.role) ?? "Project Manager";
  return (
    <ProjectManagerWorkspaceLayout user={user} organizations={organizations} organization={organization} isPlatformAdmin={isPlatformAdmin}>
      <p className="eyebrow">PROJECT MANAGER</p>
      <h1 id="workspace-title">Welcome, {user.fullName}</h1>
      <h2 className="role-workspace-heading">Project manager overview</h2>
      <p className="workspace-intro">{organization.name} · {organization.slug}</p>
      <span className="role-badge">{roleLabel}</span>
      <WorkspaceSummaryCards organizations={organizations} selectedOrganization={organization} roleLabel={roleLabel} />

      <section className="workspace-section" aria-labelledby="manager-work-title">
        <h3 id="manager-work-title">Projects and tasks</h3>
        <WorkspaceUnavailableNotice>
          Project and task screens are not available in this frontend yet. No project or task data is displayed.
        </WorkspaceUnavailableNotice>
      </section>
    </ProjectManagerWorkspaceLayout>
  );
}
