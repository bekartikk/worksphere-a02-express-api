import express from "express";
import helmet from "helmet";
import { isIP } from "node:net";
import { createCorsMiddleware } from "../config/cors.js";
import { createAuthRouter } from "../routes/auth.js";
import { createJsonErrorHandler } from "../middleware/error-handler.js";

export function createAuthServiceApp({ pool, nodeEnv, corsOrigins, ticketKey, ticketKeyId, ticketAudience, trustedGatewayAddresses, enableRefreshTokens = false }) {
  const app = express();
  const trustedGateways = new Set(trustedGatewayAddresses ?? []);
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(createCorsMiddleware(corsOrigins));
  app.use((_request, response, next) => {
    response.setHeader("Cache-Control", "private, no-store");
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  app.get("/_internal/health/ready", async (request, response) => {
    if (!isTrustedAuthReadinessPeer(request.socket.remoteAddress, trustedGateways)) {
      response.status(404).json({ status: "not_found" });
      return;
    }
    try {
      await pool.query("SELECT 1");
      response.status(200).json({ status: "ready" });
    } catch {
      response.status(503).json({ status: "not_ready" });
    }
  });
  app.use((request, response, next) => {
    const peerAddress = normalizePeerAddress(request.socket.remoteAddress);
    const clientAddress = normalizePeerAddress(request.get("x-worksphere-client-ip"));
    if (!peerAddress || !trustedGateways.has(peerAddress) || !clientAddress) {
      response.status(403).json({ error: { code: "GATEWAY_REQUIRED", message: "Authentication service is available only through its trusted gateway" } });
      return;
    }
    request.rateLimitIp = clientAddress;
    next();
  });
  app.use("/api/v1/auth", createAuthRouter({ pool, nodeEnv, corsOrigins, ticketKey, ticketKeyId, ticketAudience, enableRefreshTokens }));
  app.use((_request, response) => response.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } }));
  app.use(createJsonErrorHandler("Unhandled authentication request error"));
  return app;
}

function normalizePeerAddress(value) {
  if (typeof value !== "string") return null;
  const normalized = value.toLowerCase().startsWith("::ffff:") ? value.slice(7).toLowerCase() : value.toLowerCase();
  return isIP(normalized) ? normalized : null;
}

export function isTrustedAuthReadinessPeer(value, trustedGateways = new Set()) {
  const peerAddress = normalizePeerAddress(value);
  if (!peerAddress) return false;
  const isLoopbackPeer = peerAddress === "::1" ||
    (isIP(peerAddress) === 4 && peerAddress.startsWith("127."));
  return isLoopbackPeer || trustedGateways.has(peerAddress);
}
