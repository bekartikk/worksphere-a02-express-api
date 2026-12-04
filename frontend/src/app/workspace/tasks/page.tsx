import { WorkspaceShell } from "@/components/workspaces/workspace-shell";
import { TasksWorkspace } from "@/components/workspaces/tasks-workspace";
import { AcceptInvitationCard } from "@/components/workspaces/accept-invitation-card";
import { resolveWorkspacePageContext } from "@/lib/workspace-page-data";

export default async function TasksPage({
  searchParams
}: {
  searchParams: Promise<{ organizationId?: string; projectId?: string }>;
}) {
  const params = await searchParams;
  const ctx = await resolveWorkspacePageContext("/workspace/tasks", params.organizationId);
  if (ctx.status !== "ok") {
    return <main className="workspace-state"><h1>Workspace unavailable</h1><p>Your session could not be verified. Please try again shortly.</p></main>;
  }

  if (!ctx.selectedOrganization) {
    return (
      <WorkspaceShell user={ctx.user} organizations={ctx.organizations} selectedOrganization={null} role="account" isPlatformAdmin={ctx.isPlatformAdmin} currentPath="/workspace/tasks">
        <h1 id="workspace-title">No organization selected</h1>
        <div className="notice" role="status">Join an organization using an invitation token to view tasks.</div>
        <AcceptInvitationCard />
      </WorkspaceShell>
    );
  }

  return (
    <WorkspaceShell
      user={ctx.user}
      organizations={ctx.organizations}
      selectedOrganization={ctx.selectedOrganization}
      role={ctx.selectedOrganization.role}
      isPlatformAdmin={ctx.isPlatformAdmin}
      currentPath="/workspace/tasks"
    >
      <TasksWorkspace
        organization={ctx.selectedOrganization}
        currentUserId={ctx.user.id}
        initialProjectId={params.projectId}
      />
    </WorkspaceShell>
  );
}
