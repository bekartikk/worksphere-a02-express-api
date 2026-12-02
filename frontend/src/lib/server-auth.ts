import "server-only";

import { cookies } from "next/headers";
import type { OrganizationSummary, SafeUser } from "@/lib/api.mjs";
import {
  fetchSessionApi,
  readOrganizationList,
  readSafeUser,
  sessionCookieName
} from "@/lib/server-auth-core.mjs";

type ServerResult<T> =
  | { status: "ok"; value: T }
  | { status: "unauthenticated" | "forbidden" | "unavailable" };

async function request(path: string) {
  const environment = process.env.NODE_ENV;
  try {
    const jar = await cookies();
    const token = jar.get(sessionCookieName(environment))?.value;
    return await fetchSessionApi(path, {
      cookieValue: token,
      nodeEnv: environment,
      apiOrigin: process.env.WORKSPHERE_API_ORIGIN
    });
  } catch {
    return { status: "unavailable" as const };
  }
}

export async function getRequestUser(): Promise<ServerResult<SafeUser>> {
  const result = await request("/api/v1/auth/me");
  if (result.status !== "ok") return result;
  const user = readSafeUser(result.data);
  return user ? { status: "ok", value: user } : { status: "unavailable" };
}

export async function getRequestOrganizations(): Promise<ServerResult<OrganizationSummary[]>> {
  const result = await request("/api/v1/organizations");
  if (result.status !== "ok") return result;
  const organizations = readOrganizationList(result.data);
  return organizations ? { status: "ok", value: organizations } : { status: "unavailable" };
}

export async function getRequestPlatformAdminStatus(): Promise<ServerResult<boolean>> {
  const result = await request("/api/v1/platform/me");
  if (result.status !== "ok") return result;
  return result.data.platformAdmin === true
    ? { status: "ok", value: true }
    : { status: "forbidden" };
}
