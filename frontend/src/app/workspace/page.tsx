import { redirect } from "next/navigation";
import { WorkspaceHome } from "@/components/workspace-home";
import { getRequestOrganizations, getRequestPlatformAdminStatus, getRequestUser } from "@/lib/server-auth";

export default async function WorkspacePage({ searchParams }: { searchParams: Promise<{ organizationId?: string }> }) {
  const userResult = await getRequestUser();
  if (userResult.status === "unauthenticated") redirect("/login?returnTo=%2Fworkspace");
  if (userResult.status !== "ok") return <main className="workspace-state"><h1>Workspace unavailable</h1><p>Your session could not be verified. Please try again shortly.</p></main>;

  const [organizationsResult, platformStatus] = await Promise.all([
    getRequestOrganizations(),
    getRequestPlatformAdminStatus()
  ]);
  if (organizationsResult.status === "unauthenticated") redirect("/login?returnTo=%2Fworkspace");
  if (organizationsResult.status !== "ok") return <main className="workspace-state"><h1>Workspace unavailable</h1><p>Your organization access could not be loaded. Please try again shortly.</p></main>;

  const params = await searchParams;
  const organizations = organizationsResult.value;
  const requested = organizations.find((organization) => organization.id === params.organizationId);
  const selected = requested ?? organizations[0] ?? null;
  return <WorkspaceHome user={userResult.value} organizations={organizations} selectedOrganization={selected} isPlatformAdmin={platformStatus.status === "ok"} />;
}
