import { WorkspaceShell } from "@/components/workspaces/workspace-shell";
import { MembersTeamsWorkspace } from "@/components/workspaces/members-teams-workspace";
import { AcceptInvitationCard } from "@/components/workspaces/accept-invitation-card";
import { CreateOrganizationCard } from "@/components/workspaces/create-organization-card";
import { resolveWorkspacePageContext } from "@/lib/workspace-page-data";

export default async function MembersPage({ searchParams }: { searchParams: Promise<{ organizationId?: string }> }) {
  const params = await searchParams;
  const ctx = await resolveWorkspacePageContext("/workspace/members", params.organizationId);
  if (ctx.status !== "ok") {
    return <main className="workspace-state"><h1>Workspace unavailable</h1><p>Your session could not be verified. Please try again shortly.</p></main>;
  }

  if (!ctx.selectedOrganization) {
    return (
      <WorkspaceShell user={ctx.user} organizations={ctx.organizations} selectedOrganization={null} role="account" isPlatformAdmin={ctx.isPlatformAdmin} currentPath="/workspace/members">
        <h1 id="workspace-title">No organization selected</h1>
        <div className="notice" role="status">Join an organization using an invitation token to view members and teams.</div>
        <div className="workspace-split">
          <CreateOrganizationCard />
          <AcceptInvitationCard />
        </div>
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
      currentPath="/workspace/members"
    >
      <MembersTeamsWorkspace organization={ctx.selectedOrganization} currentUserId={ctx.user.id} />
    </WorkspaceShell>
  );
}
