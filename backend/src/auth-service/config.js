import os from "node:os";
import path from "node:path";
import { isIP } from "node:net";
import { resolveCorsOrigins } from "../config/cors.js";
import { classifyEnvironment } from "../config/environment.js";
import { decodeTicketKey } from "../auth/login-tickets.js";
import { isPrivateIpAddress, normalizeIpAddress, parseExactIpAllowlist } from "../config/network.js";

function required(value, message) {
  if (typeof value !== "string" || value.length === 0) throw new Error(message);
  return value;
}

export function resolveAuthServiceConfig(source = process.env, { interfaces = os.networkInterfaces() } = {}) {
  const nodeEnv = classifyEnvironment(source.NODE_ENV);
  const databaseUrl = required(source.WORKSPHERE_AUTH_DATABASE_URL,
    "Set WORKSPHERE_AUTH_DATABASE_URL for the isolated authentication service.");
  const ticketKeyId = required(source.WORKSPHERE_AUTH_TICKET_KEY_ID,
    "Set WORKSPHERE_AUTH_TICKET_KEY_ID for the isolated authentication service.");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(ticketKeyId)) {
    throw new Error("WORKSPHERE_AUTH_TICKET_KEY_ID has an invalid format.");
  }
  const environmentId = required(source.WORKSPHERE_AUTH_ENVIRONMENT_ID,
    "Set a unique WORKSPHERE_AUTH_ENVIRONMENT_ID for this deployment.");
  const expectedDatabase = required(source.WORKSPHERE_AUTH_EXPECTED_DATABASE,
    "Set WORKSPHERE_AUTH_EXPECTED_DATABASE for the authentication database.");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(environmentId) || !/^[A-Za-z0-9_.-]{1,63}$/.test(expectedDatabase)) {
    throw new Error("Authentication environment or database identity has an invalid format.");
  }
  const ticketAudience = `worksphere:${environmentId}:${expectedDatabase}`;
  if (source.WORKSPHERE_AUTH_TICKET_AUDIENCE !== ticketAudience) {
    throw new Error("WORKSPHERE_AUTH_TICKET_AUDIENCE must match the configured environment and database identity.");
  }
  let corsOrigins;
  let port;
  let bindAddress;
  let trustedGatewayAddresses;
  const colocated = source.WORKSPHERE_AUTH_COLOCATED === "1";
  try {
    corsOrigins = resolveCorsOrigins({
      nodeEnv,
      corsOrigins: source.CORS_ORIGINS,
      corsOrigin: source.CORS_ORIGIN
    });
    port = Number(source.AUTH_API_PORT ?? 4100);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("AUTH_API_PORT must be a valid TCP port.");
    }
    bindAddress = resolveAuthBindAddress(source.WORKSPHERE_AUTH_BIND_ADDRESS, nodeEnv, interfaces, { colocated });
    trustedGatewayAddresses = parseExactIpAllowlist(source.WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES, {
      required: nodeEnv === "production",
      defaults: nodeEnv === "development" || nodeEnv === "test" ? ["127.0.0.1", "::1"] : []
    });
    if (nodeEnv === "production" && colocated &&
        (trustedGatewayAddresses.length !== 1 || trustedGatewayAddresses[0] !== "127.0.0.1")) {
      throw new Error("Co-located production authentication must trust only the loopback business gateway.");
    }
    if (nodeEnv === "production" && !colocated && trustedGatewayAddresses.some((address) => !isPrivateIpAddress(address))) {
      throw new Error("Production authentication gateway addresses must be private IP addresses.");
    }
  } catch (error) {
    throw error;
  }
  const databaseCaCertPath = source.WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH ?? null;
  if (databaseCaCertPath !== null && !path.isAbsolute(databaseCaCertPath)) {
    throw new Error("WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH must be an absolute path.");
  }
  const ticketKey = decodeTicketKey(source.WORKSPHERE_AUTH_TICKET_KEY);
  const enableRefreshTokens = source.WORKSPHERE_AUTH_REFRESH_TOKENS === "1";
  return Object.freeze({ nodeEnv, databaseUrl, databaseCaCertPath, expectedDatabase, environmentId, ticketKeyId, ticketAudience, ticketKey, corsOrigins, port, bindAddress, trustedGatewayAddresses, enableRefreshTokens, colocated });
}

export function resolveAuthBindAddress(configuredAddress, nodeEnv, interfaces, { colocated = false } = {}) {
  if (nodeEnv === "production" && colocated) {
    if (configuredAddress !== "127.0.0.1") {
      throw new Error("Co-located production authentication must bind exactly to 127.0.0.1.");
    }
    return "127.0.0.1";
  }
  const privateAddresses = Object.values(interfaces ?? {}).flatMap((items) => items ?? [])
    .filter((item) => item.internal !== true)
    .map((item) => normalizeIpAddress(item.address))
    .filter((address) => address && isPrivateIpAddress(address) && !isLoopbackAddress(address));
  const uniquePrivateAddresses = [...new Set(privateAddresses)];

  if (configuredAddress !== undefined && configuredAddress !== "") {
    const address = normalizeIpAddress(configuredAddress);
    if (!address) throw new Error("Authentication bind address must be an assigned private interface or loopback address.");
    if (isLoopbackAddress(address)) {
      if (nodeEnv === "production") throw new Error("Production authentication must bind to an assigned private interface.");
      return address;
    }
    if (!isPrivateIpAddress(address) || !uniquePrivateAddresses.includes(address)) {
      throw new Error("WORKSPHERE_AUTH_BIND_ADDRESS must be an assigned private interface address.");
    }
    return address;
  }
  if (nodeEnv !== "production") return "127.0.0.1";
  if (uniquePrivateAddresses.length !== 1) {
    throw new Error("Production auth requires exactly one detectable private interface or an assigned WORKSPHERE_AUTH_BIND_ADDRESS.");
  }
  return uniquePrivateAddresses[0];
}

function isLoopbackAddress(address) {
  return address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
}
