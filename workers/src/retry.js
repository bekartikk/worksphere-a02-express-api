export function computeBackoffDelayMs(attempt, {
  baseDelayMs = 1000,
  maxDelayMs = 60_000,
  jitterRatio = 0,
  randomFn = Math.random
} = {}) {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RangeError("attempt must be an integer >= 1.");
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 1 || !Number.isFinite(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new RangeError("Invalid backoff bounds.");
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new RangeError("jitterRatio must be between 0 and 1.");
  }
  const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
  if (jitterRatio === 0) return Math.round(exponential);
  const randomOffset = Math.max(0, Math.min(1, Number(randomFn()))) * jitterRatio * exponential;
  return Math.min(Math.round(maxDelayMs), Math.round(exponential + randomOffset));
}

export function decideFailureDisposition(job, error, {
  nowMs = Date.now(),
  jitterRatio = 0,
  randomFn = Math.random
} = {}) {
  const errorCode = typeof error?.code === "string" && /^[A-Z0-9_]{2,64}$/.test(error.code)
    ? error.code
    : "JOB_EXECUTION_FAILED";
  const explicitlyNonRetryable = error?.retryable === false;
  const attemptsExhausted = job.attemptCount >= job.maxAttempts;

  if (explicitlyNonRetryable || attemptsExhausted) {
    return Object.freeze({
      state: "dead_lettered",
      retryable: false,
      errorCode,
      nextRunAtMs: null,
      delayMs: 0
    });
  }

  const delayMs = computeBackoffDelayMs(job.attemptCount, {
    baseDelayMs: job.backoffBaseMs,
    maxDelayMs: job.backoffMaxMs,
    jitterRatio,
    randomFn
  });
  return Object.freeze({
    state: "queued",
    retryable: true,
    errorCode,
    delayMs,
    nextRunAtMs: nowMs + delayMs
  });
}
