import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { OrganizationAdminWorkspace } from "@/components/workspaces/admin-workspace";
import { MemberWorkspace } from "@/components/workspaces/member-workspace";
import { OwnerWorkspace } from "@/components/workspaces/owner-workspace";
import { ProjectManagerWorkspace } from "@/components/workspaces/project-manager-workspace";
import { WorkspaceShell } from "@/components/workspaces/workspace-shell";
import { AcceptInvitationCard } from "@/components/workspaces/accept-invitation-card";
import { CreateOrganizationCard } from "@/components/workspaces/create-organization-card";

export function WorkspaceHome({
  user,
  organizations,
  selectedOrganization,
  isPlatformAdmin
}: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  selectedOrganization: OrganizationSummary | null;
  isPlatformAdmin: boolean;
}>) {
  if (!selectedOrganization) {
    return (
      <WorkspaceShell user={user} organizations={organizations} selectedOrganization={null} role="account" isPlatformAdmin={isPlatformAdmin}>
        <p className="eyebrow">WORKSPACE</p>
        <h1 id="workspace-title">Welcome, {user.fullName}</h1>
        <section className="workspace-section" aria-labelledby="organization-access-title">
          <h2 id="organization-access-title">Your organization access</h2>
          <div className="notice" role="status">
            You are not a member of an organization yet. Create a new organization or enter an invitation token below.
          </div>
        </section>
        <div className="workspace-split">
          <CreateOrganizationCard />
          <AcceptInvitationCard />
        </div>
      </WorkspaceShell>
    );
  }

  const props = { user, organizations, organization: selectedOrganization, isPlatformAdmin };
  switch (selectedOrganization.role) {
    case "owner":
      return <OwnerWorkspace {...props} />;
    case "admin":
      return <OrganizationAdminWorkspace {...props} />;
    case "manager":
      return <ProjectManagerWorkspace {...props} />;
    case "member":
      return <MemberWorkspace {...props} />;
    default:
      return (
        <main className="workspace-state" role="alert">
          <h1>Workspace unavailable</h1>
          <p>Your organization role could not be displayed. Please try again later.</p>
        </main>
      );
  }
}
