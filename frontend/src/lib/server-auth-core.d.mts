import type { SafeUser, OrganizationSummary } from "@/lib/api.mjs";

export type ServerApiResult =
  | { status: "ok"; data: Record<string, unknown> }
  | { status: "unauthenticated" | "forbidden" | "unavailable" };

export function sessionCookieName(nodeEnv: string | undefined): string;
export function buildSessionCookieHeader(cookieValue: unknown, nodeEnv: string | undefined): string | null;
export function resolveServerApiOrigin(configuredOrigin: string | undefined, nodeEnv: string | undefined): string | null;
export function fetchSessionApi(path: string, options: {
  cookieValue?: string;
  nodeEnv?: string;
  apiOrigin?: string;
  fetchImpl?: typeof fetch;
}): Promise<ServerApiResult>;
export function readSafeUser(data: Record<string, unknown>): SafeUser | null;
export function readOrganizationList(data: Record<string, unknown>): OrganizationSummary[] | null;
