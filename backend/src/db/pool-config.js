import { isIP } from "node:net";

const TLS_CONNECTION_PARAMETERS = new Set([
  "ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslpassword",
  "sslnegotiation", "uselibpqcompat"
]);
const TLS_FILE_PARAMETERS = new Set(["sslcert", "sslkey", "sslrootcert", "sslpassword"]);

function isLoopbackHost(host) {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "localhost" || normalized === "::1" ||
    (isIP(normalized) === 4 && normalized.startsWith("127."));
}

/** Build pg Pool options that connection-string SSL flags cannot weaken. */
export function createPostgresPoolOptions(connectionString, { nodeEnv, caCertificate } = {}) {
  if (!["development", "test", "production"].includes(nodeEnv)) {
    throw new Error("PostgreSQL connection environment is invalid.");
  }

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("PostgreSQL connection URL is invalid.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) {
    throw new Error("PostgreSQL connection URL is invalid.");
  }

  const hostOverrides = url.searchParams.getAll("host");
  if (hostOverrides.length > 1) throw new Error("PostgreSQL connection host is ambiguous.");
  const connectionHost = hostOverrides[0] ?? url.hostname;
  if (!connectionHost || /[,\s]/u.test(connectionHost)) {
    throw new Error("PostgreSQL connection host is ambiguous.");
  }
  const normalizedHost = connectionHost.replace(/^\[|\]$/g, "").toLowerCase();
  const local = connectionHost.startsWith("/") || isLoopbackHost(normalizedHost);
  if (nodeEnv === "production" && local) {
    throw new Error("Production PostgreSQL connections must use a remote verified-TLS endpoint.");
  }

  const tlsParameters = [...url.searchParams.entries()];
  const tlsParameterNames = tlsParameters
    .map(([name]) => name.toLowerCase())
    .filter((name) => TLS_CONNECTION_PARAMETERS.has(name));
  if (new Set(tlsParameterNames).size !== tlsParameterNames.length) {
    throw new Error("PostgreSQL TLS connection parameters must not be repeated.");
  }
  for (const [name] of tlsParameters) {
    if (TLS_FILE_PARAMETERS.has(name.toLowerCase())) {
      throw new Error("PostgreSQL TLS certificate paths must use the dedicated CA configuration.");
    }
  }
  const tlsValues = new Map(tlsParameters.map(([name, value]) => [name.toLowerCase(), value.toLowerCase()]));
  if (local && (tlsValues.get("ssl") === "no-verify" || tlsValues.get("sslmode") === "no-verify")) {
    throw new Error("PostgreSQL certificate verification cannot be disabled.");
  }
  const localTlsRequested = tlsValues.get("ssl") === "true" || tlsValues.get("ssl") === "1" ||
    ["prefer", "require", "verify-ca", "verify-full"].includes(tlsValues.get("sslmode")) ||
    tlsValues.get("sslnegotiation") === "direct";
  for (const [name] of tlsParameters) {
    if (TLS_CONNECTION_PARAMETERS.has(name.toLowerCase())) url.searchParams.delete(name);
  }

  const options = { connectionString: url.toString() };
  if (!local || localTlsRequested || caCertificate !== undefined) {
    if (caCertificate !== undefined &&
        !(typeof caCertificate === "string" && caCertificate.length > 0) &&
        !(Buffer.isBuffer(caCertificate) && caCertificate.length > 0)) {
      throw new Error("Configured PostgreSQL CA certificate is invalid.");
    }
    options.ssl = {
      rejectUnauthorized: true,
      ...(caCertificate === undefined ? {} : { ca: caCertificate })
    };
  } else {
    // Local development may use loopback or a Unix socket; do not inherit PGSSLMODE.
    options.ssl = false;
  }
  return options;
}
