"use client";

import { useEffect, useState } from "react";
import {
  ApiError,
  getAnalyticsOverview,
  type AnalyticsOverviewPayload,
  type OrganizationSummary
} from "@/lib/api.mjs";

export function ReportsWorkspace({
  organization
}: Readonly<{
  organization: OrganizationSummary;
}>) {
  const canViewReports = ["owner", "admin", "manager"].includes(organization.role);
  const [report, setReport] = useState<AnalyticsOverviewPayload | null>(null);
  const [loading, setLoading] = useState(canViewReports);
  const [unavailableMessage, setUnavailableMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!canViewReports) return;
    let cancelled = false;
    async function loadReport() {
      setLoading(true);
      setUnavailableMessage(null);
      try {
        const data = await getAnalyticsOverview(organization.id);
        if (!cancelled) setReport(data);
      } catch (error) {
        if (!cancelled) {
          setUnavailableMessage(
            error instanceof ApiError
              ? error.message
              : "Organization analytics are currently unavailable."
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void loadReport();
    return () => {
      cancelled = true;
    };
  }, [organization.id, canViewReports]);

  return (
    <div className="workspace-stack">
      <div className="workspace-heading-row">
        <div>
          <p className="eyebrow">REPORTS</p>
          <h1 id="workspace-title">{organization.name} analytics</h1>
        </div>
      </div>

      {!canViewReports ? (
        <div className="notice" role="status">Analytics reports are available only to Owner, Admin, and Project Manager roles.</div>
      ) : loading ? (
        <div className="notice" role="status">Loading analytics overview…</div>
      ) : unavailableMessage || !report ? (
        <div className="notice" role="status">
          {unavailableMessage ?? "Analytics service is not currently running in this environment."} No fabricated metrics are displayed.
        </div>
      ) : (
        <>
          <dl className="workspace-summary-grid" aria-label="Organization analytics summary">
            <div className="workspace-summary-card">
              <dt>Total projects</dt>
              <dd>{report.total_projects} ({report.active_projects} active)</dd>
            </div>
            <div className="workspace-summary-card">
              <dt>Total tasks</dt>
              <dd>{report.total_tasks} ({report.completion_rate_pct}% done)</dd>
            </div>
            <div className="workspace-summary-card">
              <dt>Overdue / Unassigned open</dt>
              <dd>{report.overdue_metrics.overdue_count} overdue · {report.overdue_metrics.unassigned_open_count} unassigned</dd>
            </div>
          </dl>

          <section className="workspace-card" aria-labelledby="metric-availability-heading">
            <h2 id="metric-availability-heading">Metric source availability</h2>
            <ul className="compact-list">
              {Object.entries(report.metric_availability).map(([key, state]) => (
                <li key={key}>
                  <span>{key}</span>
                  <small>{state}</small>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
