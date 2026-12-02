import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { WorkspaceShell, type WorkspaceShellRole } from "./workspace-shell";

type OrganizationLayoutProps = Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  organization: OrganizationSummary;
  isPlatformAdmin: boolean;
  children: React.ReactNode;
}>;

function OrganizationRoleLayout({ role, user, organizations, organization, isPlatformAdmin, children }: OrganizationLayoutProps & {
  role: Exclude<WorkspaceShellRole, "platform_admin" | "account">;
}) {
  return <WorkspaceShell user={user} organizations={organizations} selectedOrganization={organization} role={role} isPlatformAdmin={isPlatformAdmin}>{children}</WorkspaceShell>;
}

export function OwnerWorkspaceLayout(props: OrganizationLayoutProps) {
  return <OrganizationRoleLayout {...props} role="owner" />;
}

export function OrganizationAdminWorkspaceLayout(props: OrganizationLayoutProps) {
  return <OrganizationRoleLayout {...props} role="admin" />;
}

export function ProjectManagerWorkspaceLayout(props: OrganizationLayoutProps) {
  return <OrganizationRoleLayout {...props} role="manager" />;
}

export function MemberWorkspaceLayout(props: OrganizationLayoutProps) {
  return <OrganizationRoleLayout {...props} role="member" />;
}

export function PlatformAdminWorkspaceLayout({ user, children }: Readonly<{ user: SafeUser; children: React.ReactNode }>) {
  return <WorkspaceShell user={user} organizations={[]} selectedOrganization={null} role="platform_admin">{children}</WorkspaceShell>;
}
