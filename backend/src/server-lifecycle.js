/** Install idempotent, bounded HTTP shutdown handlers for the business API. */
export function installGracefulShutdown({
  server,
  closeResources = async () => {},
  processObject = process,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  exit = (code) => processObject.exit(code),
  logger = console,
  timeoutMs = 10_000,
}) {
  let shutdownStarted = false;
  let finished = false;
  let shutdownTimer;
  const handlers = new Map();

  const removeHandlers = () => {
    for (const [signal, handler] of handlers) processObject.removeListener?.(signal, handler);
    handlers.clear();
  };

  const finish = (code) => {
    if (finished) return;
    finished = true;
    if (shutdownTimer !== undefined) clearTimeoutFn(shutdownTimer);
    removeHandlers();
    exit(code);
  };

  const shutdown = (signal) => {
    if (shutdownStarted || finished) return;
    shutdownStarted = true;
    logger.info?.(`${signal} received; shutting down gracefully`);
    shutdownTimer = setTimeoutFn(() => {
      logger.error?.("WorkSphere API shutdown exceeded its deadline.");
      finish(1);
    }, timeoutMs);
    shutdownTimer?.unref?.();

    const closeResourcesAfterServer = async (serverError = null) => {
      let failed = serverError !== null;
      try {
        await closeResources();
      } catch {
        failed = true;
        logger.error?.("WorkSphere API resources could not be closed cleanly.");
      }
      finish(failed ? 1 : 0);
    };

    try {
      server.close((error) => { void closeResourcesAfterServer(error ?? null); });
    } catch {
      void closeResourcesAfterServer(new Error("HTTP server close failed."));
    }
  };

  for (const signal of ["SIGTERM", "SIGINT"]) {
    const handler = () => shutdown(signal);
    handlers.set(signal, handler);
    processObject.on(signal, handler);
  }

  return () => {
    if (shutdownTimer !== undefined) clearTimeoutFn(shutdownTimer);
    removeHandlers();
  };
}
