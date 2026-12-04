import Link from "next/link";
import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { getRoleLabel } from "@/lib/workspace.mjs";
import { WorkspaceSummaryCards } from "./workspace-shell";
import { ProjectManagerWorkspaceLayout } from "./workspace-layouts";

export function ProjectManagerWorkspace({ user, organizations, organization, isPlatformAdmin }: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  organization: OrganizationSummary;
  isPlatformAdmin: boolean;
}>) {
  const roleLabel = getRoleLabel(organization.role) ?? "Project Manager";
  const orgQuery = `?organizationId=${encodeURIComponent(organization.id)}`;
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
        <p>Manage projects, milestones, task assignments, and delivery teams inside {organization.name}.</p>
        <div className="workspace-quick-links">
          <Link className="secondary-button" href={`/workspace/projects${orgQuery}`}>Open projects</Link>
          <Link className="secondary-button" href={`/workspace/tasks${orgQuery}`}>Open tasks</Link>
          <Link className="secondary-button" href={`/workspace/teams${orgQuery}`}>Manage teams</Link>
          <Link className="secondary-button" href={`/workspace/reports${orgQuery}`}>View reports</Link>
        </div>
      </section>
    </ProjectManagerWorkspaceLayout>
  );
}
