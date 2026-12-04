import { redirect } from "next/navigation";
import { getRequestOrganizations, getRequestPlatformAdminStatus, getRequestUser } from "@/lib/server-auth";
import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";

export type WorkspacePageContext =
  | { status: "unavailable" }
  | {
      status: "ok";
      user: SafeUser;
      organizations: OrganizationSummary[];
      selectedOrganization: OrganizationSummary | null;
      isPlatformAdmin: boolean;
    };

export async function resolveWorkspacePageContext(
  returnPath: string,
  organizationId?: string
): Promise<WorkspacePageContext> {
  const userResult = await getRequestUser();
  const encodedReturn = encodeURIComponent(
    organizationId ? `${returnPath}?organizationId=${organizationId}` : returnPath
  );
  if (userResult.status === "unauthenticated") redirect(`/login?returnTo=${encodedReturn}`);
  if (userResult.status !== "ok") return { status: "unavailable" };

  const [organizationsResult, platformStatus] = await Promise.all([
    getRequestOrganizations(),
    getRequestPlatformAdminStatus()
  ]);
  if (organizationsResult.status === "unauthenticated") redirect(`/login?returnTo=${encodedReturn}`);
  if (organizationsResult.status !== "ok") return { status: "unavailable" };

  const organizations = organizationsResult.value;
  const requested = organizations.find((organization) => organization.id === organizationId);
  const selectedOrganization = requested ?? organizations[0] ?? null;

  return {
    status: "ok",
    user: userResult.value,
    organizations,
    selectedOrganization,
    isPlatformAdmin: platformStatus.status === "ok"
  };
}
