import { createHash } from "node:crypto";

export const ATTACHMENT_UPLOAD_WINDOW_SECONDS = 60 * 60;
export const ATTACHMENT_UPLOAD_LIMIT = 10;
export const ATTACHMENT_RATE_LIMIT_QUERY_TIMEOUT_MS = 2_000;
export const ATTACHMENT_RATE_LIMIT_MAX_PENDING_QUERIES = 4;

const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONSUME_RATE_LIMIT_SQL = `
  SELECT allowed, request_count, resets_at
  FROM worksphere_rate_limit.consume_rate_limit($1::bytea, $2::integer, $3::integer)
`;

export function createAttachmentUploadRateLimitDigest(userId) {
  if (typeof userId !== "string" || !USER_ID_PATTERN.test(userId)) return null;
  return createHash("sha256")
    .update("worksphere:attachment-upload:v1\0", "utf8")
    .update(userId.toLowerCase(), "utf8")
    .digest();
}

function resumeRequest(request) {
  if (request && !request.destroyed && !request.readableEnded) request.resume?.();
}

function respondUnavailable(response, request, logger) {
  resumeRequest(request);
  try {
    logger?.error?.({
      component: "attachments",
      event: "shared_rate_limit.unavailable",
      errorCode: "RATE_LIMIT_UNAVAILABLE"
    });
  } catch { /* Logging must not alter the fail-closed decision. */ }
  response.status(503).json({
    error: { code: "RATE_LIMIT_UNAVAILABLE", message: "Upload service is temporarily unavailable." }
  });
}

export function createAttachmentUploadRateLimiter({
  pool, now = Date.now, logger,
  queryTimeoutMs = ATTACHMENT_RATE_LIMIT_QUERY_TIMEOUT_MS,
  maxPendingQueries = ATTACHMENT_RATE_LIMIT_MAX_PENDING_QUERIES
} = {}) {
  if (!Number.isSafeInteger(queryTimeoutMs) || queryTimeoutMs < 1 ||
      !Number.isSafeInteger(maxPendingQueries) || maxPendingQueries < 1) {
    throw new TypeError("Attachment rate-limit query bounds must be positive integers.");
  }
  let pendingQueries = 0;

  return async function limitAttachmentUploads(request, response, next) {
    const userId = request.auth?.userId;
    const digest = createAttachmentUploadRateLimitDigest(userId);
    if (!digest) {
      resumeRequest(request);
      response.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Authentication required" } });
      return;
    }

    if (!pool || typeof pool.query !== "function") {
      respondUnavailable(response, request, logger);
      return;
    }

    // A timed-out HTTP request must not free its permit while its database query
    // is still pending. This caps orphaned/slow work per limiter instance.
    if (pendingQueries >= maxPendingQueries) {
      respondUnavailable(response, request, logger);
      return;
    }

    pendingQueries++;
    const queryOutcome = Promise.resolve().then(() => pool.query(CONSUME_RATE_LIMIT_SQL, [
        digest,
        ATTACHMENT_UPLOAD_WINDOW_SECONDS,
        ATTACHMENT_UPLOAD_LIMIT
      ])).then(
        (result) => ({ status: "completed", result }),
        () => ({ status: "failed" })
      ).then((outcome) => {
        pendingQueries--;
        return outcome;
      });
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: "timeout" }), queryTimeoutMs);
    });
    const outcome = await Promise.race([queryOutcome, deadline]);
    if (timer) clearTimeout(timer);
    if (outcome.status !== "completed") {
      respondUnavailable(response, request, logger);
      return;
    }
    const row = outcome.result.rows?.length === 1 ? outcome.result.rows[0] : null;

    const resetsAt = row?.resets_at instanceof Date ? row.resets_at.getTime() : Date.parse(row?.resets_at);
    if (typeof row?.allowed !== "boolean" || !Number.isFinite(resetsAt)) {
      respondUnavailable(response, request, logger);
      return;
    }
    if (row.allowed) {
      next();
      return;
    }

    resumeRequest(request);
    const currentTime = now();
    const nowMs = currentTime instanceof Date ? currentTime.getTime() : Number(currentTime);
    const retryAfterSeconds = Number.isFinite(nowMs)
      ? Math.min(ATTACHMENT_UPLOAD_WINDOW_SECONDS, Math.max(1, Math.ceil((resetsAt - nowMs) / 1000)))
      : 1;
    response.setHeader("Retry-After", String(retryAfterSeconds));
    response.status(429).json({
      error: { code: "TOO_MANY_REQUESTS", message: "Too many attachment uploads; try again later." }
    });
  };
}
