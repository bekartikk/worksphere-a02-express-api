import { classifyEnvironment } from "./environment.js";

const LOCAL_DEVELOPMENT_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3100"
];

function parseOriginList(value) {
  return value.split(",").map((origin) => origin.trim()).filter(Boolean);
}

function assertValidOrigins(origins) {
  for (const origin of origins) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error("CORS origins must be exact HTTP or HTTPS origins.");
    }
    if (!(parsed.protocol === "http:" || parsed.protocol === "https:") || parsed.origin !== origin) {
      throw new Error("CORS origins must be exact HTTP or HTTPS origins.");
    }
  }
}

export function resolveCorsOrigins({ nodeEnv, corsOrigins, corsOrigin }) {
  const environment = classifyEnvironment(nodeEnv);
  let origins;
  if (corsOrigins !== undefined) {
    origins = parseOriginList(corsOrigins);
  } else if (environment !== "development") {
    if (!corsOrigin) throw new Error(`${environment} requires an explicit CORS_ORIGINS or CORS_ORIGIN allowlist.`);
    origins = [corsOrigin];
  } else {
    origins = [...new Set([
      corsOrigin ?? "http://localhost:3000",
      ...LOCAL_DEVELOPMENT_ORIGINS
    ])];
  }

  if (origins.length === 0) {
    throw new Error("At least one CORS origin must be configured.");
  }
  assertValidOrigins(origins);
  return origins;
}
import cors from "cors";

export function createCorsMiddleware(options = {}) {
  const origins = Array.isArray(options) ? options : resolveCorsOrigins(options);
  return cors({ origin: origins, credentials: true });
}
