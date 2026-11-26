import { Router } from "express";
import { checkDatabase } from "../db/pool.js";

export const healthRouter = Router();

healthRouter.get("/", (_request, response) => {
  response.status(200).json({
    status: "ok",
    service: "worksphere-api",
    timestamp: new Date().toISOString()
  });
});

healthRouter.get("/ready", async (_request, response) => {
  try {
    await checkDatabase();
    response.status(200).json({ status: "ready", dependencies: { postgres: "ok" } });
  } catch (error) {
    response.status(503).json({
      status: "not_ready",
      dependencies: { postgres: "unavailable" },
      message: process.env.NODE_ENV === "production" ? undefined : error.message
    });
  }
});