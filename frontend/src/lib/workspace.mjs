const ROLE_LABELS = Object.freeze({
  owner: "Owner",
  admin: "Organization Admin",
  manager: "Project Manager",
  member: "Member"
});

const ROLE_NAVIGATION = Object.freeze({
  owner: Object.freeze([
    { label: "Overview", href: "/workspace", available: true },
    { label: "Organization settings", href: null, available: false },
    { label: "Members", href: null, available: false },
    { label: "Invitations", href: null, available: false },
    { label: "Ownership", href: null, available: false },
    { label: "Projects", href: null, available: false },
    { label: "Tasks", href: null, available: false },
    { label: "Reports", href: null, available: false }
  ]),
  admin: Object.freeze([
    { label: "Overview", href: "/workspace", available: true },
    { label: "Organization settings", href: null, available: false },
    { label: "Members", href: null, available: false },
    { label: "Invitations", href: null, available: false },
    { label: "Projects", href: null, available: false },
    { label: "Tasks", href: null, available: false },
    { label: "Reports", href: null, available: false }
  ]),
  manager: Object.freeze([
    { label: "Overview", href: "/workspace", available: true },
    { label: "Projects", href: null, available: false },
    { label: "Tasks", href: null, available: false },
    { label: "Reports", href: null, available: false }
  ]),
  member: Object.freeze([
    { label: "Overview", href: "/workspace", available: true },
    { label: "My tasks", href: null, available: false },
    { label: "Projects", href: null, available: false }
  ])
});

export function getRoleLabel(role) {
  return typeof role === "string" ? ROLE_LABELS[role] ?? null : null;
}

export function getRoleNavigation(role) {
  return typeof role === "string" ? ROLE_NAVIGATION[role] ?? [] : [];
}

export function safeReturnTo(value, fallback = "/workspace") {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") ||
      value.includes("\\") || /[\u0000-\u001f\u007f]/u.test(value)) return fallback;
  try {
    const parsed = new URL(value, "https://worksphere.invalid");
    if (parsed.origin !== "https://worksphere.invalid") return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
