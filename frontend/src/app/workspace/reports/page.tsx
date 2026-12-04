import { WorkspaceShell } from "@/components/workspaces/workspace-shell";
import { ReportsWorkspace } from "@/components/workspaces/reports-workspace";
import { AcceptInvitationCard } from "@/components/workspaces/accept-invitation-card";
import { resolveWorkspacePageContext } from "@/lib/workspace-page-data";

export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ organizationId?: string }> }) {
  const params = await searchParams;
  const ctx = await resolveWorkspacePageContext("/workspace/reports", params.organizationId);
  if (ctx.status !== "ok") {
    return <main className="workspace-state"><h1>Workspace unavailable</h1><p>Your session could not be verified. Please try again shortly.</p></main>;
  }

  if (!ctx.selectedOrganization) {
    return (
      <WorkspaceShell user={ctx.user} organizations={ctx.organizations} selectedOrganization={null} role="account" isPlatformAdmin={ctx.isPlatformAdmin} currentPath="/workspace/reports">
        <h1 id="workspace-title">No organization selected</h1>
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
      currentPath="/workspace/reports"
    >
      <ReportsWorkspace organization={ctx.selectedOrganization} />
    </WorkspaceShell>
  );
}
