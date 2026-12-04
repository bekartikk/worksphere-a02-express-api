"use client";

import Link from "next/link";
import { useState } from "react";
import type { WorkspaceNavigationItem } from "@/lib/workspace.mjs";

function withOrgParam(href: string, organizationId?: string) {
  return organizationId && href.startsWith("/workspace")
    ? `${href}?organizationId=${encodeURIComponent(organizationId)}`
    : href;
}

export function MobileWorkspaceNavigation({
  items,
  label,
  organizationId,
  currentPath = "/workspace"
}: Readonly<{
  items: WorkspaceNavigationItem[];
  label: string;
  organizationId?: string;
  currentPath?: string;
}>) {
  const [expanded, setExpanded] = useState(false);
  const navigationId = "mobile-workspace-navigation";
  const buttonLabel = `${expanded ? "Close" : "Open"} ${label.toLowerCase()} navigation`;

  return (
    <div className="mobile-workspace-navigation">
      <button
        className="mobile-navigation-toggle"
        type="button"
        aria-expanded={expanded}
        aria-controls={navigationId}
        onClick={() => setExpanded((value) => !value)}
      >
        {buttonLabel}
      </button>
      <nav id={navigationId} aria-label={label} hidden={!expanded}>
        <ul className="workspace-nav">
          {items.map((item) => (
            <li key={item.label}>
              {item.available && item.href ? (
                <Link
                  aria-current={item.href === currentPath ? "page" : undefined}
                  href={withOrgParam(item.href, organizationId)}
                  onClick={() => setExpanded(false)}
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
    </div>
  );
}
