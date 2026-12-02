// Keep OS/profile locations needed by Node, temporary files, and locating the installed Chrome.
// Tool-specific variables are passed explicitly per child profile below.
const PLATFORM_ENVIRONMENT_KEYS = Object.freeze([
  "PATH",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432"
]);

const SERVICE_ENVIRONMENT_KEYS = Object.freeze({
  playwright: new Set([
    "NODE_ENV",
    "WORKSPHERE_E2E_REUSE_EXISTING_SERVERS",
    "WORKSPHERE_E2E_API_PORT",
    "WORKSPHERE_E2E_WEB_PORT"
  ]),
  mockApi: new Set(["WORKSPHERE_MOCK_API_PORT"]),
  next: new Set([
    "NODE_ENV",
    "WORKSPHERE_API_ORIGIN",
    "NEXT_TELEMETRY_DISABLED"
  ])
});

function findEnvironmentKey(environment, name) {
  const normalizedName = name.toLowerCase();
  return Object.keys(environment).find((key) => key.toLowerCase() === normalizedName);
}

export function createE2EChildEnvironment(service, parentEnvironment = process.env, serviceVariables = {}) {
  const allowedServiceKeys = SERVICE_ENVIRONMENT_KEYS[service];
  if (!allowedServiceKeys) throw new TypeError("Unknown E2E child process type.");

  const environment = {};
  for (const name of PLATFORM_ENVIRONMENT_KEYS) {
    const key = findEnvironmentKey(parentEnvironment, name);
    if (key !== undefined && typeof parentEnvironment[key] === "string") {
      environment[name] = parentEnvironment[key];
    }
  }

  for (const name of allowedServiceKeys) {
    const key = findEnvironmentKey(serviceVariables, name);
    if (key !== undefined && typeof serviceVariables[key] === "string") {
      environment[name] = serviceVariables[key];
    }
  }

  return environment;
}
