const COOKIE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function sessionCookieName(nodeEnv) {
  return nodeEnv === "development" ? "worksphere_session_dev" : "__Host-worksphere_session";
}

export function buildSessionCookieHeader(cookieValue, nodeEnv) {
  if (typeof cookieValue !== "string" || !COOKIE_TOKEN_PATTERN.test(cookieValue)) return null;
  return `${sessionCookieName(nodeEnv)}=${cookieValue}`;
}

export function resolveServerApiOrigin(configuredOrigin, nodeEnv) {
  const origin = configuredOrigin ?? (nodeEnv === "development" ? "http://127.0.0.1:4000" : null);
  if (typeof origin !== "string" || !origin) return null;
  try {
    const parsed = new URL(origin);
    if (!(["http:", "https:"].includes(parsed.protocol)) || parsed.origin !== origin ||
        parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash ||
        (nodeEnv === "production" && parsed.protocol !== "https:")) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export async function fetchSessionApi(path, {
  cookieValue,
  nodeEnv,
  apiOrigin,
  fetchImpl = globalThis.fetch
} = {}) {
  const cookieHeader = buildSessionCookieHeader(cookieValue, nodeEnv);
  if (!cookieHeader) return { status: "unauthenticated" };
  const origin = resolveServerApiOrigin(apiOrigin, nodeEnv);
  if (!origin || typeof fetchImpl !== "function" || typeof path !== "string" ||
      !path.startsWith("/api/v1/") || path.startsWith("//") || path.includes("\\")) {
    return { status: "unavailable" };
  }

  try {
    const response = await fetchImpl(new URL(path, origin), {
      method: "GET",
      headers: { accept: "application/json", cookie: cookieHeader },
      cache: "no-store",
      redirect: "manual"
    });
    if (response.status === 401) return { status: "unauthenticated" };
    if (response.status === 403) return { status: "forbidden" };
    if (!response.ok) return { status: "unavailable" };
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(contentType)) {
      return { status: "unavailable" };
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return { status: "unavailable" };
    }
    if (!data || typeof data !== "object") return { status: "unavailable" };
    return { status: "ok", data };
  } catch {
    return { status: "unavailable" };
  }
}

export function readSafeUser(data) {
  const user = data?.user;
  if (!user || typeof user.id !== "string" || typeof user.email !== "string" ||
      typeof user.fullName !== "string" || typeof user.createdAt !== "string") return null;
  return { id: user.id, email: user.email, fullName: user.fullName, createdAt: user.createdAt };
}

const VALID_ROLES = new Set(["owner", "admin", "manager", "member"]);

export function readOrganizationList(data) {
  if (!Array.isArray(data?.organizations)) return null;
  const organizations = [];
  for (const item of data.organizations) {
    if (!item || typeof item.id !== "string" || typeof item.name !== "string" ||
        typeof item.slug !== "string" || !VALID_ROLES.has(item.role) ||
        typeof item.createdAt !== "string") return null;
    organizations.push({
      id: item.id,
      name: item.name,
      slug: item.slug,
      role: item.role,
      createdAt: item.createdAt
    });
  }
  return organizations;
}
