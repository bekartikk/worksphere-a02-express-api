import { WorkspaceShell } from "@/components/workspaces/workspace-shell";
import { InvitationsWorkspace } from "@/components/workspaces/invitations-workspace";
import { AcceptInvitationCard } from "@/components/workspaces/accept-invitation-card";
import { resolveWorkspacePageContext } from "@/lib/workspace-page-data";

export default async function InvitationsPage({ searchParams }: { searchParams: Promise<{ organizationId?: string }> }) {
  const params = await searchParams;
  const ctx = await resolveWorkspacePageContext("/workspace/invitations", params.organizationId);
  if (ctx.status !== "ok") {
    return <main className="workspace-state"><h1>Workspace unavailable</h1><p>Your session could not be verified. Please try again shortly.</p></main>;
  }

  if (!ctx.selectedOrganization) {
    return (
      <WorkspaceShell user={ctx.user} organizations={ctx.organizations} selectedOrganization={null} role="account" isPlatformAdmin={ctx.isPlatformAdmin} currentPath="/workspace/invitations">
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
      currentPath="/workspace/invitations"
    >
      <InvitationsWorkspace organization={ctx.selectedOrganization} />
    </WorkspaceShell>
  );
}
