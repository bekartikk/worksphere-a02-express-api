import http from "node:http";
import https from "node:https";
import { normalizeIpAddress } from "../config/network.js";

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade"
]);
const MAX_AUTH_BODY_BYTES = 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000;

export function isAuthenticationPath(requestUrl) {
  try {
    const pathname = new URL(requestUrl, "http://gateway.invalid").pathname;
    return pathname === "/api/v1/auth" || pathname.startsWith("/api/v1/auth/");
  } catch {
    return false;
  }
}

export function validateAuthServiceOrigin(value, nodeEnv) {
  if (!value) {
    if (nodeEnv === "production") throw new Error("AUTH_SERVICE_ORIGIN must be configured in production.");
    return new URL("http://127.0.0.1:4100");
  }
  let origin;
  try { origin = new URL(value); } catch { throw new Error("AUTH_SERVICE_ORIGIN must be an exact HTTP service origin."); }
  if (!(["http:", "https:"].includes(origin.protocol) && origin.origin === value &&
      !origin.username && !origin.password && origin.pathname === "/" && !origin.search && !origin.hash)) {
    throw new Error("AUTH_SERVICE_ORIGIN must be an exact HTTP service origin without credentials or paths.");
  }
  if (nodeEnv === "production" && origin.protocol !== "https:") {
    const loopbackHostnames = ["127.0.0.1", "[::1]"];
    if (!loopbackHostnames.includes(origin.hostname)) {
      throw new Error("Production AUTH_SERVICE_ORIGIN must use HTTPS.");
    }
  }
  if (nodeEnv === "development" && origin.protocol === "http:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) {
    throw new Error("Development HTTP authentication service must use loopback.");
  }
  return origin;
}

export function proxyAuthenticationRequest(request, response, authServiceOrigin, {
  clientIp = request.rateLimitIp ?? request.ip ?? request.socket?.remoteAddress,
  maxBodyBytes = MAX_AUTH_BODY_BYTES,
  timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS
} = {}) {
  if (!isAuthenticationPath(request.url ?? request.originalUrl ?? "")) {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Route not found" } }));
    return;
  }
  if (!["GET", "HEAD", "POST", "OPTIONS"].includes(request.method)) {
    response.writeHead(405, { allow: "GET, HEAD, POST, OPTIONS", "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } }));
    return;
  }
  const declaredLength = request.headers?.["content-length"];
  if (declaredLength !== undefined && (!/^\d+$/.test(String(declaredLength)) || Number(declaredLength) > maxBodyBytes)) {
    response.writeHead(413, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "REQUEST_TOO_LARGE", message: "Request body is too large" } }));
    request.resume?.();
    return;
  }
  let target;
  try { target = new URL(authServiceOrigin); } catch {
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } }));
    return;
  }
  if (!(target.protocol === "http:" || target.protocol === "https:") || !target.hostname ||
      target.username || target.password || target.pathname !== "/" || target.search || target.hash ||
      target.origin !== authServiceOrigin) {
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } }));
    request.resume?.();
    return;
  }

  const transport = target.protocol === "https:" ? https : http;
  const incomingConnectionHeaders = connectionNominatedHeaders(request.headers?.connection);
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lowerName = name.toLowerCase();
    if (lowerName !== "host" && !isForwardedClientIpHeader(lowerName) &&
        !HOP_BY_HOP.has(lowerName) && !incomingConnectionHeaders.has(lowerName)) headers[name] = value;
  }
  headers.host = target.host;
  const verifiedClientIp = normalizeIpAddress(clientIp);
  if (verifiedClientIp) headers["x-worksphere-client-ip"] = verifiedClientIp;
  const upstream = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    method: request.method,
    path: request.url,
    headers
  }, (upstreamResponse) => {
    upstreamResponse.setTimeout(timeoutMs, () => upstreamResponse.destroy(new Error("upstream response timeout")));
    upstreamResponse.on("error", failUnavailable);
    const responseHeaders = {};
    const responseConnectionHeaders = connectionNominatedHeaders(upstreamResponse.headers.connection);
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      const lowerName = name.toLowerCase();
      if (!HOP_BY_HOP.has(lowerName) && !responseConnectionHeaders.has(lowerName) && value !== undefined) responseHeaders[name] = value;
    }
    response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);
    upstreamResponse.pipe(response);
  });
  let failed = false;
  let bodyBytes = 0;
  const failUnavailable = () => {
    if (failed || response.writableEnded) return;
    failed = true;
    if (response.headersSent) return response.destroy();
    response.writeHead(502, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } }));
  };
  const failTooLarge = () => {
    if (failed || response.writableEnded) return;
    failed = true;
    request.unpipe?.(upstream);
    upstream.destroy();
    if (!response.headersSent) {
      response.writeHead(413, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "REQUEST_TOO_LARGE", message: "Request body is too large" } }));
    } else response.destroy();
    request.resume?.();
  };
  upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", () => {
    if (!failed) failUnavailable();
  });
  request.on("data", (chunk) => {
    bodyBytes += chunk.length;
    if (bodyBytes > maxBodyBytes) failTooLarge();
  });
  request.on("aborted", () => upstream.destroy());
  request.on("error", () => upstream.destroy());
  response.on("close", () => {
    if (!response.writableEnded) upstream.destroy();
  });
  request.pipe(upstream);
}

function connectionNominatedHeaders(value) {
  const nominated = new Set();
  for (const part of String(value ?? "").split(",")) {
    const name = part.trim().toLowerCase();
    if (/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(name)) nominated.add(name);
  }
  return nominated;
}

function isForwardedClientIpHeader(name) {
  return name === "forwarded" || name === "x-forwarded-for" || name === "x-forwarded-host" ||
    name === "x-forwarded-proto" || name === "x-forwarded-port" || name === "x-worksphere-client-ip";
}
