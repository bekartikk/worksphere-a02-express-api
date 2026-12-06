import os from "node:os";
import path from "node:path";
import { resolveCorsOrigins } from "./cors.js";
import { classifyEnvironment, resolveAuthReadinessRequired, resolveBusinessEnvironment, resolveBusinessPort } from "./environment.js";
import { validateAuthServiceOrigin } from "../gateway/auth-proxy.js";
import { parseExactIpAllowlist } from "./network.js";

// This runs before application startup and removes auth-only inherited values.
// The business process never loads a shared dotenv file.
const configSource = resolveBusinessEnvironment(process.env);

const nodeEnv = classifyEnvironment(configSource.NODE_ENV);
const authReadinessSetting = configSource.WORKSPHERE_AUTH_READINESS_REQUIRED;
if (authReadinessSetting !== undefined && !["0", "1"].includes(authReadinessSetting)) {
  throw new Error("WORKSPHERE_AUTH_READINESS_REQUIRED must be 0 or 1.");
}
const attachmentStorageRoot = configSource.WORKSPHERE_ATTACHMENT_STORAGE_ROOT ??
  (nodeEnv === "production" ? null : path.join(os.tmpdir(), "worksphere-private-attachments"));
if (attachmentStorageRoot !== null && !path.isAbsolute(attachmentStorageRoot)) {
  throw new Error("WORKSPHERE_ATTACHMENT_STORAGE_ROOT must be an absolute private directory outside the repository.");
}
const databaseCaCertPath = configSource.WORKSPHERE_DATABASE_CA_CERT_PATH ?? null;
if (databaseCaCertPath !== null && !path.isAbsolute(databaseCaCertPath)) {
  throw new Error("WORKSPHERE_DATABASE_CA_CERT_PATH must be an absolute path.");
}
const trustedProxyAddresses = parseExactIpAllowlist(configSource.WORKSPHERE_TRUSTED_PROXY_ADDRESSES, {
  // Without an explicitly verified proxy peer, trust no forwarded headers.
  // This is the safe default for platforms whose ingress addresses are dynamic.
  required: false
});

export const env = {
  nodeEnv,
  port: resolveBusinessPort(configSource),
  host: "0.0.0.0",
  databaseUrl: configSource.DATABASE_URL ?? "",
  databaseCaCertPath,
  attachmentStorageRoot,
  authServiceOrigin: validateAuthServiceOrigin(configSource.AUTH_SERVICE_ORIGIN, nodeEnv).origin,
  analyticsServiceOrigin: configSource.ANALYTICS_SERVICE_ORIGIN ?? "",
  analyticsHmacKey: configSource.ANALYTICS_SERVICE_HMAC_KEY ?? "",
  analyticsHmacKeyId: configSource.ANALYTICS_SERVICE_HMAC_KEY_ID ?? "",
  analyticsTimeoutMs: configSource.ANALYTICS_SERVICE_TIMEOUT_MS ? Number(configSource.ANALYTICS_SERVICE_TIMEOUT_MS) : 5000,
  trustedProxyAddresses,
  authReadinessRequired: resolveAuthReadinessRequired(nodeEnv, authReadinessSetting),
  corsOrigins: resolveCorsOrigins({
    nodeEnv,
    corsOrigins: configSource.CORS_ORIGINS,
    corsOrigin: configSource.CORS_ORIGIN
  })
};
