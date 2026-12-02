import Link from "next/link";
import type { SafeUser } from "@/lib/api.mjs";
import { WorkspaceUnavailableNotice } from "./workspace-shell";
import { PlatformAdminWorkspaceLayout } from "./workspace-layouts";

export function PlatformAdminWorkspace({ user }: Readonly<{ user: SafeUser }>) {
  return (
    <PlatformAdminWorkspaceLayout user={user}>
      <p className="eyebrow">PLATFORM ADMINISTRATOR</p>
      <h1 id="platform-title">Platform overview</h1>
      <p className="platform-verified" role="status">Platform administration access is verified.</p>
      <dl className="workspace-summary-grid" aria-label="Platform summary">
        <div className="workspace-summary-card">
          <dt>Platform administration access</dt>
          <dd>Verified</dd>
        </div>
        <div className="workspace-summary-card">
          <dt>Organization directory</dt>
          <dd>Unavailable</dd>
        </div>
      </dl>
      <section className="workspace-section" aria-labelledby="platform-operations-title">
        <h2 id="platform-operations-title">Platform operations</h2>
        <WorkspaceUnavailableNotice>
          Platform organization directory is unavailable because no platform directory API exists.
        </WorkspaceUnavailableNotice>
        <p className="tenant-data-boundary">
          This platform workspace does not load or display private tenant projects, tasks, or member records.
        </p>
        <Link className="workspace-secondary-link" href="/workspace">Organization workspace</Link>
      </section>
    </PlatformAdminWorkspaceLayout>
  );
}
