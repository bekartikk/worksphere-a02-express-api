import { setTimeout as defaultSetTimeout, clearTimeout as defaultClearTimeout } from "node:timers";

/**
 * Coordinates the lifecycle of one or more WorkSphere child services.
 * A child is settled only after its "close" event, not merely "exit".
 */
export function startServiceSupervisor({
  services,
  spawn,
  processObject = process,
  setTimeoutFn = defaultSetTimeout,
  clearTimeoutFn = defaultClearTimeout,
  gracePeriodMs = 12_000,
  killWaitMs = 1_000,
  exit = (code) => processObject.exit(code),
  logger = console,
}) {
  if (!Array.isArray(services) || services.length === 0) {
    throw new TypeError("At least one service definition is required.");
  }
  if (typeof spawn !== "function") {
    throw new TypeError("A child-process spawn function is required.");
  }
  if (!Number.isFinite(gracePeriodMs) || gracePeriodMs < 0
      || !Number.isFinite(killWaitMs) || killWaitMs < 0) {
    throw new TypeError("Shutdown timeouts must be non-negative finite numbers.");
  }

  let shuttingDown = false;
  let finished = false;
  let exitCode = 0;
  let graceTimer = null;
  let killWaitTimer = null;
  const records = [];
  const signalHandlers = new Map();

  const clearTimers = () => {
    if (graceTimer !== null) {
      clearTimeoutFn(graceTimer);
      graceTimer = null;
    }
    if (killWaitTimer !== null) {
      clearTimeoutFn(killWaitTimer);
      killWaitTimer = null;
    }
  };

  const removeSignalHandlers = () => {
    for (const [signal, handler] of signalHandlers) {
      processObject.removeListener?.(signal, handler);
    }
    signalHandlers.clear();
  };

  const liveRecords = () => records.filter((record) => record.child && !record.closed);

  const finishIfSettled = () => {
    if (finished || !shuttingDown || liveRecords().length !== 0) return;
    finished = true;
    clearTimers();
    removeSignalHandlers();
    exit(exitCode);
  };

  const forceKillRemaining = () => {
    if (finished) return;
    let sentKill = false;
    for (const record of liveRecords()) {
      try {
        if (record.child.kill("SIGKILL") !== false) sentKill = true;
      } catch (error) {
        logger.error?.(`Could not force-stop ${record.name}: ${error.message}`);
      }
    }

    if (liveRecords().length === 0) {
      finishIfSettled();
      return;
    }
    if (!sentKill || killWaitMs === 0) {
      exitCode = 1;
      finished = true;
      clearTimers();
      removeSignalHandlers();
      exit(exitCode);
      return;
    }
    killWaitTimer = setTimeoutFn(() => {
      killWaitTimer = null;
      if (liveRecords().length > 0) exitCode = 1;
      finished = true;
      clearTimers();
      removeSignalHandlers();
      exit(exitCode);
    }, killWaitMs);
  };

  const beginShutdown = (reason, requestedExitCode = 0, signal = "SIGTERM") => {
    if (finished) return;
    if (shuttingDown) {
      if (requestedExitCode !== 0) exitCode = 1;
      return;
    }

    shuttingDown = true;
    exitCode = requestedExitCode === 0 ? 0 : 1;

    for (const record of liveRecords()) {
      try {
        record.child.kill(signal);
      } catch (error) {
        exitCode = 1;
        logger.error?.(`Could not stop ${record.name}: ${error.message}`);
      }
    }

    if (liveRecords().length === 0) {
      finishIfSettled();
      return;
    }

    graceTimer = setTimeoutFn(() => {
      graceTimer = null;
      logger.error?.(`WorkSphere shutdown grace period expired (${reason}).`);
      exitCode = 1;
      forceKillRemaining();
    }, gracePeriodMs);
  };

  const onChildClose = (record, code, signal) => {
    if (record.closed) return;
    record.closed = true;
    record.closeCode = code;
    record.closeSignal = signal;

    if (!shuttingDown) {
      // A child ending unexpectedly means the requested service set failed.
      beginShutdown(`${record.name} stopped unexpectedly`, 1, "SIGTERM");
    } else if (code !== 0 && code !== null) {
      exitCode = 1;
    }
    finishIfSettled();
  };

  for (const signal of ["SIGINT", "SIGTERM"]) {
    const handler = () => beginShutdown(`received ${signal}`, 0, signal);
    signalHandlers.set(signal, handler);
    processObject.on(signal, handler);
  }

  for (const service of services) {
    if (shuttingDown) break;
    const record = {
      name: service.name,
      child: null,
      closed: false,
      closeCode: null,
      closeSignal: null,
    };
    records.push(record);

    try {
      const child = spawn(service.command, service.args ?? [], service.options ?? {});
      if (!child || typeof child.once !== "function" || typeof child.kill !== "function") {
        throw new TypeError(`spawn() did not return a valid child process for ${service.name}.`);
      }
      record.child = child;
      child.once("error", (error) => {
        logger.error?.(`WorkSphere ${service.name} process error: ${error.message}`);
        if (!record.closed) beginShutdown(`${service.name} process error`, 1, "SIGTERM");
      });
      child.once("close", (code, signal) => onChildClose(record, code, signal));
    } catch (error) {
      record.closed = true;
      record.closeCode = 1;
      logger.error?.(`WorkSphere ${service.name} process could not be started: ${error.message}`);
      beginShutdown(`${service.name} spawn failure`, 1, "SIGTERM");
      break;
    }
  }

  if (shuttingDown) finishIfSettled();

  return {
    get shuttingDown() { return shuttingDown; },
    get finished() { return finished; },
    get exitCode() { return exitCode; },
    get children() {
      return records.map((record) => ({
        name: record.name,
        child: record.child,
        closed: record.closed,
        closeCode: record.closeCode,
        closeSignal: record.closeSignal,
      }));
    },
    shutdown: (signal = "SIGTERM") => beginShutdown(`manual ${signal}`, 0, signal),
  };
}
