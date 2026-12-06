import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createColocatedAuthServiceProcessEnvironment,
  createAuthServiceProcessEnvironment,
  createBusinessProcessEnvironment,
  resolveLauncherAuthReadinessSetting,
} from "./config/environment.js";
import { startServiceSupervisor } from "./process-supervisor.js";

const supportedModes = new Set(["business", "auth", "both"]);
const [service, ...flags] = process.argv.slice(2);

if (!supportedModes.has(service)) {
  console.error("Use the WorkSphere service launcher with business, auth, or both and optional --watch.");
  process.exit(2);
}

const watchFlag = flags.includes("--watch");
const businessSource = fileURLToPath(new URL("./server.js", import.meta.url));
const authSource = fileURLToPath(new URL("./auth-service/server.js", import.meta.url));
const services = [];
const colocatedAuth = service === "both"
  ? createColocatedAuthServiceProcessEnvironment(process.env)
  : null;

if (service === "business" || service === "both") {
  services.push({
    name: "business",
    command: process.execPath,
    args: [...(watchFlag ? ["--watch"] : []), businessSource],
    options: {
      env: createBusinessProcessEnvironment({
        ...process.env,
        ...(colocatedAuth ? { AUTH_SERVICE_ORIGIN: colocatedAuth.origin } : {}),
        WORKSPHERE_AUTH_READINESS_REQUIRED: resolveLauncherAuthReadinessSetting(service, process.env),
      }),
      stdio: "inherit",
      windowsHide: true,
    },
  });
}

if (service === "auth" || service === "both") {
  services.push({
    name: "auth",
    command: process.execPath,
    args: [...(watchFlag ? ["--watch"] : []), authSource],
    options: {
      env: colocatedAuth?.environment ?? createAuthServiceProcessEnvironment(process.env),
      stdio: "inherit",
      windowsHide: true,
    },
  });
}

startServiceSupervisor({ services, spawn });
