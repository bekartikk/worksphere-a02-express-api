import Link from "next/link";
import type { OrganizationRole, OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import { getRoleNavigation, type WorkspaceNavigationItem } from "@/lib/workspace.mjs";
import { SignOutButton } from "@/components/sign-out-button";
import { MobileWorkspaceNavigation } from "./mobile-workspace-navigation";

export type WorkspaceShellRole = OrganizationRole | "platform_admin" | "account";

function getNavigation(role: WorkspaceShellRole): WorkspaceNavigationItem[] {
  if (role === "platform_admin") {
    return [
      { label: "Overview", href: "/platform", available: true },
      { label: "Organization directory", href: null, available: false },
      { label: "Platform operations", href: null, available: false }
    ];
  }
  return role === "account" ? [] : getRoleNavigation(role);
}

function withOrgParam(href: string, organizationId?: string) {
  return organizationId && href.startsWith("/workspace")
    ? `${href}?organizationId=${encodeURIComponent(organizationId)}`
    : href;
}

export function WorkspaceShell({
  user,
  organizations,
  selectedOrganization,
  role,
  isPlatformAdmin = false,
  currentPath = "/workspace",
  children
}: Readonly<{
  user: SafeUser;
  organizations: OrganizationSummary[];
  selectedOrganization: OrganizationSummary | null;
  role: WorkspaceShellRole;
  isPlatformAdmin?: boolean;
  currentPath?: string;
  children: React.ReactNode;
}>) {
  const navigation = getNavigation(role);
  const isPlatform = role === "platform_admin";
  const canShowPlatformLink = isPlatformAdmin && role !== "platform_admin";
  const showOrganizationPicker = Boolean(selectedOrganization && organizations.length > 1);
  const showSidebar = navigation.length > 0 || showOrganizationPicker || canShowPlatformLink;

  return (
    <main className="workspace-shell" data-workspace-role={role}>
      <header className="workspace-header">
        <Link className="auth-brand workspace-brand" href="/">WorkSphere</Link>
        <div className="workspace-header-actions">
          <details className="user-menu">
            <summary aria-label="Open user menu">{user.fullName}<span>Account</span></summary>
            <div className="user-menu-content">
              <p>{user.email}</p>
              <p>Signed in</p>
            </div>
          </details>
          <SignOutButton />
        </div>
      </header>

      <div className={`workspace-layout${role === "account" ? " workspace-layout-account" : ""}`}>
        {showSidebar && (
          <aside className="workspace-sidebar" aria-label="Workspace navigation">
            {showOrganizationPicker && selectedOrganization && (
              <form className="organization-picker" action={currentPath} method="get">
                <label htmlFor="organizationId">Organization</label>
                <select
                  id="organizationId"
                  name="organizationId"
                  defaultValue={selectedOrganization.id}
                >
                  {organizations.map((organization) => (
                    <option key={organization.id} value={organization.id}>{organization.name}</option>
                  ))}
                </select>
                <button className="secondary-button" type="submit">Switch organization</button>
              </form>
            )}
            {navigation.length > 0 && (
              <div className="workspace-navigation-group">
                <nav className="desktop-workspace-nav" aria-label={isPlatform ? "Platform administration" : "Organization workspace"}>
                  <ul className="workspace-nav">
                    {navigation.map((item) => (
                      <li key={item.label}>
                        {item.available && item.href ? (
                          <Link
                            aria-current={item.href === currentPath ? "page" : undefined}
                            href={withOrgParam(item.href, selectedOrganization?.id)}
                          >
                            {item.label}
                          </Link>
                        ) : (
                          <span className="planned-nav" aria-disabled="true">
                            <span>{item.label}</span><small>Unavailable</small>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </nav>
                <MobileWorkspaceNavigation
                  items={navigation}
                  label={isPlatform ? "Platform administration" : "Organization workspace"}
                  organizationId={selectedOrganization?.id}
                  currentPath={currentPath}
                />
              </div>
            )}
            {canShowPlatformLink && (
              <Link className="platform-link" href="/platform">Platform administration</Link>
            )}
          </aside>
        )}
        <div className="workspace-content">{children}</div>
      </div>
    </main>
  );
}

export function WorkspaceSummaryCards({
  organizations,
  selectedOrganization,
  roleLabel
}: Readonly<{
  organizations: OrganizationSummary[];
  selectedOrganization: OrganizationSummary;
  roleLabel: string;
}>) {
  const summaries = [
    { label: "Accessible organizations", value: String(organizations.length) },
    { label: "Active organization", value: selectedOrganization.name },
    { label: "Your membership", value: roleLabel }
  ];

  return (
    <dl className="workspace-summary-grid" aria-label="Workspace summary">
      {summaries.map((summary) => (
        <div className="workspace-summary-card" key={summary.label}>
          <dt>{summary.label}</dt>
          <dd>{summary.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function WorkspaceUnavailableNotice({ children }: Readonly<{ children: React.ReactNode }>) {
  return <div className="notice workspace-unavailable" role="status">{children}</div>;
}
