export function createOriginGuard(allowedOrigins) {
  const allowed = new Set(allowedOrigins);
  return function requireAllowedOrigin(request, response, next) {
    const origin = request.get?.("origin") ?? request.headers?.origin;
    if (typeof origin !== "string" || !allowed.has(origin)) {
      response.status(403).json({ error: { code: "ORIGIN_REJECTED", message: "Request origin is not allowed" } });
      return;
    }
    next();
  };
}

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Enforce an allowlisted browser Origin on state-changing HTTP methods while
 * leaving read-only GET, HEAD, and OPTIONS requests unaffected.
 */
export function createStateChangingOriginGuard(allowedOrigins) {
  const requireAllowedOrigin = createOriginGuard(allowedOrigins);
  return function guardStateChangingOrigin(request, response, next) {
    if (SAFE_HTTP_METHODS.has(request.method)) {
      next();
      return;
    }
    requireAllowedOrigin(request, response, next);
  };
}

/**
 * In-memory fixed-window per-key rate limiter backed by a process-local Map.
 * Multi-instance limitation: buckets are stored only in each Node.js process
 * memory and are not shared across horizontal instances or persisted across
 * restarts; effective limits scale by instance count until a shared store is used.
 */
export function createRateLimiter({ limit, windowMs, now = Date.now, maxKeys = 10_000, keyGenerator }) {
  const buckets = new Map();
  const cleanupIntervalMs = Math.max(1, Math.min(windowMs, 60_000));
  let nextCleanupAt = 0;
  return function rateLimit(request, response, next) {
    const timestamp = now();
    if (timestamp >= nextCleanupAt) {
      for (const [key, bucket] of buckets) {
        if (timestamp - bucket.startedAt >= windowMs) buckets.delete(key);
      }
      nextCleanupAt = timestamp + cleanupIntervalMs;
    }
    // Express does not trust forwarded IP headers by default. Use request.ip (socket-based
    // unless the deployment explicitly configures a trusted proxy).
    const generatedKey = keyGenerator?.(request);
    const key = typeof generatedKey === "string" && generatedKey.length > 0
      ? generatedKey
      : typeof request.rateLimitIp === "string" ? request.rateLimitIp
        : typeof request.ip === "string" ? request.ip : "unknown";
    let bucket = buckets.get(key);
    if (bucket && timestamp - bucket.startedAt >= windowMs) {
      buckets.delete(key);
      bucket = undefined;
    }
    if (!bucket) {
      if (buckets.size >= maxKeys) {
        // Evict the least recently used key rather than globally blocking all new clients.
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      bucket = { startedAt: timestamp, count: 0 };
    }
    buckets.delete(key);
    buckets.set(key, bucket);
    bucket.count++;
    if (bucket.count > limit) {
      response.setHeader?.("Retry-After", String(Math.max(1, Math.ceil((windowMs - (timestamp - bucket.startedAt)) / 1000))));
      response.status(429).json({ error: { code: "TOO_MANY_REQUESTS", message: "Too many requests; try again later" } });
      return;
    }
    next();
  };
}
