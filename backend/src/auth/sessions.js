import { createHash, randomBytes } from "node:crypto";
import { classifyEnvironment } from "../config/environment.js";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function sessionCookieName(nodeEnv) {
  return classifyEnvironment(nodeEnv) === "development" ? "worksphere_session_dev" : "__Host-worksphere_session";
}

export function refreshCookieName(nodeEnv) {
  return classifyEnvironment(nodeEnv) === "development" ? "worksphere_refresh_dev" : "__Host-worksphere_refresh";
}

export function createSessionToken() {
  return randomBytes(32).toString("base64url");
}

export function createRefreshToken() {
  return randomBytes(32).toString("base64url");
}

export function digestSessionToken(token) {
  return createHash("sha256").update(token, "utf8").digest();
}

export function digestSessionTokenHex(token) {
  return digestSessionToken(token).toString("hex");
}

export function readSessionCookie(request, cookieName) {
  const cookieHeader = request.headers?.cookie;
  if (typeof cookieHeader !== "string") return null;
  const matches = cookieHeader.split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(cookieName.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

export function readRefreshCookie(request, nodeEnv) {
  return readSessionCookie(request, refreshCookieName(nodeEnv));
}

export function sessionCookie(token, nodeEnv, expiresAt) {
  const environment = classifyEnvironment(nodeEnv);
  const secure = environment !== "development";
  const name = sessionCookieName(environment);
  const expiry = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) throw new TypeError("A database session expiry is required.");
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Expires=${expiry.toUTCString()}`;
}

export function refreshCookie(token, nodeEnv, expiresAt) {
  const environment = classifyEnvironment(nodeEnv);
  const secure = environment !== "development";
  const name = refreshCookieName(environment);
  const expiry = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) throw new TypeError("A database refresh expiry is required.");
  // __Host- cookies require Path=/ without a Domain attribute.
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Expires=${expiry.toUTCString()}`;
}

export function expiredSessionCookie(nodeEnv) {
  const environment = classifyEnvironment(nodeEnv);
  const secure = environment !== "development";
  return `${sessionCookieName(environment)}=; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export function expiredRefreshCookie(nodeEnv) {
  const environment = classifyEnvironment(nodeEnv);
  const secure = environment !== "development";
  return `${refreshCookieName(environment)}=; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}
