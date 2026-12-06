import { Router } from "express";
import { isIP } from "node:net";
import { env } from "../config/env.js";
import { checkDatabase } from "../db/pool.js";

async function checkInternalAuthReadiness(authServiceOrigin) {
  let origin;
  try {
    origin = new URL(authServiceOrigin);
  } catch {
    throw new Error("Internal auth readiness is unavailable.");
  }
  const host = origin.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLoopback = host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
  if ((!isLoopback && origin.protocol !== "https:") || !["http:", "https:"].includes(origin.protocol) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Internal auth readiness is unavailable.");
  }

  const controller = new AbortController();
  let deadlineTimer;
  let rejectDeadline;
  const deadline = new Promise((_resolve, reject) => {
    rejectDeadline = reject;
  });
  deadlineTimer = setTimeout(() => {
    controller.abort();
    rejectDeadline(new Error("Auth readiness deadline exceeded."));
  }, 1_000);

  const operation = (async () => {
    let response;
    try {
      response = await fetch(new URL("/_internal/health/ready", origin), {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error("Auth readiness returned an unavailable status.");
    } catch (error) {
      controller.abort();
      throw error;
    }
  })();

  try {
    await Promise.race([operation, deadline]);
  } catch {
    throw new Error("Internal auth readiness is unavailable.");
  } finally {
    clearTimeout(deadlineTimer);
  }
}

export function createHealthRouter({
  nodeEnv = env.nodeEnv,
  checkDatabaseFn = checkDatabase,
  authReadinessRequired = env.authReadinessRequired,
  authServiceOrigin = env.authServiceOrigin,
  checkAuthServiceFn = () => checkInternalAuthReadiness(authServiceOrigin),
} = {}) {
  const router = Router();

  router.get("/", (_request, response) => {
    response.status(200).json({
      status: "ok",
      service: "worksphere-api",
      timestamp: new Date().toISOString()
    });
  });

  router.get("/ready", async (_request, response) => {
    try {
      await checkDatabaseFn();
    } catch (error) {
      const sqlState = typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
        ? error.code
        : "unknown";
      console.error("PostgreSQL readiness check failed.", { nodeEnv, sqlState });
      response.status(503).json({
        status: "not_ready",
        dependencies: { postgres: "unavailable" },
        message: nodeEnv === "production" ? undefined : "Readiness check failed."
      });
      return;
    }

    const dependencies = { postgres: "ok" };
    if (nodeEnv === "production" || authReadinessRequired) {
      try {
        await checkAuthServiceFn();
        dependencies.authentication = "ok";
      } catch {
        response.status(503).json({
          status: "not_ready",
          dependencies: { ...dependencies, authentication: "unavailable" }
        });
        return;
      }
    }
    response.status(200).json({ status: "ready", dependencies });
  });

  return router;
}

export const healthRouter = createHealthRouter();
