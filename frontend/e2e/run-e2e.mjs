import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createE2EChildEnvironment } from "./child-environment.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const apiPort = readPort("WORKSPHERE_E2E_API_PORT", 4311);
const webPort = readPort("WORKSPHERE_E2E_WEB_PORT", 3101);
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const webOrigin = `http://127.0.0.1:${webPort}`;
const startupTimeoutMs = 120_000;
const shutdownTimeoutMs = 15_000;
const children = [];
let interrupted = false;

function readPort(name, fallback) {
  const value = process.env[name] ?? String(fallback);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return port;
}

function startProcess(name, executable, args, environmentType, serviceVariables) {
  const child = spawn(executable, args, {
    cwd: projectRoot,
    env: createE2EChildEnvironment(environmentType, process.env, serviceVariables),
    stdio: "inherit",
    windowsHide: true,
    shell: false
  });
  const processRecord = { name, child, closed: null, error: null };
  processRecord.closed = new Promise((resolveClose) => {
    child.once("close", (code, signal) => resolveClose({ code, signal }));
  });
  child.once("error", (error) => {
    processRecord.error = error;
  });
  children.push(processRecord);
  return processRecord;
}

function portStatus(port) {
  return new Promise((resolveStatus, rejectStatus) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      socket.destroy();
      rejectStatus(new Error(`Could not establish whether local port ${port} is free`));
    }, 1_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolveStatus("occupied");
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      if (error.code === "ECONNREFUSED") resolveStatus("free");
      else rejectStatus(new Error(`Could not verify local port ${port} (${error.code ?? "socket error"})`));
    });
  });
}

async function assertPortFree(port) {
  if (await portStatus(port) !== "free") {
    throw new Error(`Local E2E port ${port} is already in use; no existing process was changed`);
  }
}

async function waitForUrl(name, url, processRecord, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "not available";
  while (Date.now() < deadline) {
    if (interrupted) throw new Error("E2E run interrupted during server startup");
    if (processRecord.error) throw new Error(`${name} could not start`);
    if (processRecord.child.exitCode !== null || processRecord.child.signalCode !== null) {
      const exit = await processRecord.closed;
      throw new Error(`${name} exited before becoming ready (${exit.code ?? exit.signal ?? "unknown"})`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_500), redirect: "manual" });
      if (response.ok) return;
      lastStatus = `HTTP ${response.status}`;
    } catch {
      lastStatus = "not available";
    }
    await delay(250);
  }
  throw new Error(`${name} did not become ready within ${timeoutMs}ms (${lastStatus})`);
}

async function stopProcess(processRecord) {
  const { child, name } = processRecord;
  if (child.exitCode !== null || child.signalCode !== null) return await processRecord.closed;

  if (!child.kill("SIGTERM")) throw new Error(`${name} rejected the direct SIGTERM signal`);
  const result = await new Promise((resolveResult) => {
    const timer = setTimeout(() => resolveResult(null), shutdownTimeoutMs);
    processRecord.closed.then((closed) => {
      clearTimeout(timer);
      resolveResult(closed);
    });
  });
  if (!result) {
    throw new Error(`${name} did not exit after a direct SIGTERM signal; no process-tree force-kill was attempted`);
  }
  return result;
}

async function waitForPortClosed(port) {
  const deadline = Date.now() + shutdownTimeoutMs;
  while (Date.now() < deadline) {
    if (await portStatus(port) === "free") return;
    await delay(200);
  }
  throw new Error(`E2E server still listens on local port ${port} after its owned process exited`);
}

async function runPlaywright() {
  const playwrightCli = resolve(projectRoot, "node_modules/@playwright/test/cli.js");
  const playwright = startProcess("Playwright", process.execPath, [playwrightCli, "test", ...process.argv.slice(2)], "playwright", {
    NODE_ENV: "test",
    WORKSPHERE_E2E_REUSE_EXISTING_SERVERS: "1",
    WORKSPHERE_E2E_API_PORT: String(apiPort),
    WORKSPHERE_E2E_WEB_PORT: String(webPort)
  });
  const result = await playwright.closed;
  if (result.code !== 0) {
    throw new Error(`Playwright exited with ${result.code ?? result.signal ?? "unknown status"}`);
  }
}

function handleSignal() {
  interrupted = true;
  const playwright = children.find((processRecord) => processRecord.name === "Playwright");
  if (playwright && playwright.child.exitCode === null && playwright.child.signalCode === null) {
    playwright.child.kill("SIGTERM");
  }
}

process.once("SIGINT", handleSignal);
process.once("SIGTERM", handleSignal);

let failure = null;
try {
  if (apiPort === webPort) throw new Error("WORKSPHERE_E2E_API_PORT and WORKSPHERE_E2E_WEB_PORT must be different");
  await assertPortFree(apiPort);
  await assertPortFree(webPort);

  const mockApi = startProcess("Mock API", process.execPath, [resolve(projectRoot, "e2e/mock-api-server.mjs")], "mockApi", {
    WORKSPHERE_MOCK_API_PORT: String(apiPort)
  });
  mockApi.port = apiPort;
  await waitForUrl("Mock API", `${apiOrigin}/__health`, mockApi, 15_000);

  const nextCli = resolve(projectRoot, "node_modules/next/dist/bin/next");
  const nextServer = startProcess("Next.js test server", process.execPath, [
    nextCli,
    "dev",
    "--hostname",
    "127.0.0.1",
    "--port",
    String(webPort)
  ], "next", {
    NODE_ENV: "development",
    WORKSPHERE_API_ORIGIN: apiOrigin,
    NEXT_TELEMETRY_DISABLED: "1"
  });
  nextServer.port = webPort;
  await waitForUrl("Next.js test server", webOrigin, nextServer, startupTimeoutMs);

  if (interrupted) throw new Error("E2E run interrupted before tests started");
  await runPlaywright();
} catch (error) {
  failure = error instanceof Error ? error : new Error("E2E runner failed");
} finally {
  const cleanupErrors = [];
  for (const processRecord of [...children].reverse()) {
    try {
      await stopProcess(processRecord);
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message : `${processRecord.name} cleanup failed`);
    }
  }
  for (const { port } of children.filter((processRecord) => processRecord.port !== undefined)) {
    try {
      await waitForPortClosed(port);
    } catch (error) {
      cleanupErrors.push(error instanceof Error ? error.message : `Port ${port} cleanup failed`);
    }
  }
  if (cleanupErrors.length) {
    const cleanupMessage = `E2E cleanup failed: ${cleanupErrors.join("; ")}`;
    failure = failure ? new Error(`${failure.message}; ${cleanupMessage}`) : new Error(cleanupMessage);
  }
}

if (failure) {
  console.error(failure.message);
  process.exitCode = interrupted ? 130 : 1;
} else {
  console.log("E2E servers stopped; their configured ports are closed.");
}
