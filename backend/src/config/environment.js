const SUPPORTED_ENVIRONMENTS = new Set(["development", "test", "production"]);
const AUTH_SERVICE_ONLY_ENVIRONMENT_KEYS = Object.freeze([
  "WORKSPHERE_AUTH_DATABASE_URL", "WORKSPHERE_AUTH_TICKET_KEY", "WORKSPHERE_AUTH_TICKET_KEY_ID",
  "WORKSPHERE_AUTH_TICKET_AUDIENCE", "WORKSPHERE_AUTH_ENVIRONMENT_ID", "WORKSPHERE_AUTH_EXPECTED_DATABASE",
  "WORKSPHERE_AUTH_BIND_ADDRESS", "WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES", "WORKSPHERE_AUTH_REFRESH_TOKENS",
  "WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH",
  "WORKSPHERE_TEST_AUTH_DATABASE_URL", "WORKSPHERE_TEST_AUTH_TICKET_KEY", "WORKSPHERE_TEST_AUTH_TICKET_KEY_ID",
  "WORKSPHERE_TEST_AUTH_TICKET_AUDIENCE", "WORKSPHERE_TEST_AUTH_ENVIRONMENT_ID", "WORKSPHERE_TEST_AUTH_EXPECTED_DATABASE"
]);

const BUSINESS_ENVIRONMENT_KEYS = Object.freeze([
  "NODE_ENV", "PORT", "API_PORT", "DATABASE_URL", "CORS_ORIGINS", "CORS_ORIGIN", "AUTH_SERVICE_ORIGIN",
  "WORKSPHERE_TRUSTED_PROXY_ADDRESSES", "WORKSPHERE_AUTH_READINESS_REQUIRED",
  "WORKSPHERE_ATTACHMENT_STORAGE_ROOT", "WORKSPHERE_DATABASE_CA_CERT_PATH",
  "ANALYTICS_SERVICE_ORIGIN", "ANALYTICS_SERVICE_HMAC_KEY", "ANALYTICS_SERVICE_HMAC_KEY_ID",
  "ANALYTICS_SERVICE_TIMEOUT_MS"
]);

export function classifyEnvironment(value) {
  if (typeof value !== "string" || !SUPPORTED_ENVIRONMENTS.has(value)) {
    throw new Error("Set NODE_ENV explicitly to development, test, or production.");
  }
  return value;
}

const PROCESS_RUNTIME_KEYS = new Set(["path", "systemroot", "windir", "temp", "tmp", "comspec", "pathext"]);
const AUTH_SHARED_KEYS = Object.freeze(["NODE_ENV", "CORS_ORIGINS", "CORS_ORIGIN", "AUTH_API_PORT"]);

function copyAllowedEnvironment(source, allowedKeys) {
  const environment = {};
  const allowed = new Set(allowedKeys);
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key) || PROCESS_RUNTIME_KEYS.has(key.toLowerCase())) environment[key] = value;
  }
  return environment;
}

export function createBusinessProcessEnvironment(source = process.env) {
  return copyAllowedEnvironment(source, BUSINESS_ENVIRONMENT_KEYS);
}

export function createAuthServiceProcessEnvironment(source = process.env) {
  return copyAllowedEnvironment(source, [
    ...AUTH_SHARED_KEYS,
    ...AUTH_SERVICE_ONLY_ENVIRONMENT_KEYS.filter((key) => !key.startsWith("WORKSPHERE_TEST_"))
  ]);
}

export function createColocatedAuthServiceProcessEnvironment(source = process.env) {
  const environment = createAuthServiceProcessEnvironment(source);
  const port = resolvePort(source.AUTH_API_PORT, 4100, "AUTH_API_PORT");
  if (port === resolveBusinessPort(source)) {
    throw new Error("Co-located authentication and business services must use different ports.");
  }
  environment.WORKSPHERE_AUTH_COLOCATED = "1";
  environment.WORKSPHERE_AUTH_BIND_ADDRESS = "127.0.0.1";
  environment.WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES = "127.0.0.1";
  return { environment, origin: `http://127.0.0.1:${port}` };
}

export function resolveBusinessPort(source = {}) {
  return resolvePort(source.PORT ?? source.API_PORT, 4000, "PORT or API_PORT");
}

function resolvePort(value, fallback, settingName) {
  const raw = value ?? String(fallback);
  if (typeof raw !== "string" || !/^\d+$/u.test(raw)) {
    throw new Error(`${settingName} must be an integer TCP port.`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${settingName} must be an integer TCP port from 1 to 65535.`);
  }
  return port;
}

export function resolveLauncherAuthReadinessSetting(service, source = process.env) {
  if (source.WORKSPHERE_AUTH_READINESS_REQUIRED !== undefined &&
      !["0", "1"].includes(source.WORKSPHERE_AUTH_READINESS_REQUIRED)) {
    throw new Error("WORKSPHERE_AUTH_READINESS_REQUIRED must be 0 or 1.");
  }
  if (service === "both" || (service === "business" && source.NODE_ENV === "production") ||
      source.WORKSPHERE_AUTH_READINESS_REQUIRED === "1") return "1";
  return "0";
}

export function resolveAuthReadinessRequired(nodeEnv, configuredValue) {
  if (configuredValue !== undefined && !["0", "1"].includes(configuredValue)) {
    throw new Error("WORKSPHERE_AUTH_READINESS_REQUIRED must be 0 or 1.");
  }
  return nodeEnv === "production" || configuredValue === "1";
}

// The business API refuses inherited auth credentials; the supported launcher
// starts it with a separate allowlisted child environment.
export function resolveBusinessEnvironment(source = process.env) {
  if (AUTH_SERVICE_ONLY_ENVIRONMENT_KEYS.some((key) => source[key] !== undefined)) {
    throw new Error("Business API received authentication-only environment settings; launch services with isolated environments.");
  }
  return Object.fromEntries(BUSINESS_ENVIRONMENT_KEYS
    .filter((key) => source[key] !== undefined)
    .map((key) => [key, source[key]]));
}
