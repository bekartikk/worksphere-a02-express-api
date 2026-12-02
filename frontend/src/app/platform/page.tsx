import Link from "next/link";
import { redirect } from "next/navigation";
import { getRequestPlatformAdminStatus, getRequestUser } from "@/lib/server-auth";
import { PlatformAdminWorkspace } from "@/components/workspaces/platform-admin-workspace";

export default async function PlatformPage() {
  const user = await getRequestUser();
  if (user.status === "unauthenticated") redirect("/login?returnTo=%2Fplatform");
  if (user.status !== "ok") return <main className="workspace-state" role="alert"><h1>Platform access unavailable</h1><p>Your session could not be verified. Please try again shortly.</p></main>;

  const status = await getRequestPlatformAdminStatus();
  if (status.status === "unauthenticated") redirect("/login?returnTo=%2Fplatform");
  if (status.status === "forbidden") {
    return (
      <main className="workspace-state" role="alert">
        <h1>Access denied</h1>
        <p>Platform administration is available only to designated platform administrators.</p>
        <Link href="/workspace">Return to your workspace</Link>
      </main>
    );
  }
  if (status.status !== "ok") return <main className="workspace-state" role="alert"><h1>Platform access unavailable</h1><p>We could not verify platform access. Please try again shortly.</p></main>;

  return <PlatformAdminWorkspace user={user.value} />;
}
