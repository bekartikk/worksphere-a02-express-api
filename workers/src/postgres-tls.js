import path from "node:path";
import { readFile } from "node:fs/promises";

const TLS_PARAMETER_PREFIX = "ssl";

/** Build pg options that always verify the certificate chain and endpoint name. */
export async function createVerifiedPostgresPoolOptions(databaseUrl, caCertPath = null) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("WORKSPHERE_WORKER_DATABASE_URL must be a valid PostgreSQL URL.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) {
    throw new Error("WORKSPHERE_WORKER_DATABASE_URL must be a valid PostgreSQL URL.");
  }
  if ([...url.searchParams.keys()].some((name) => name.toLowerCase().startsWith(TLS_PARAMETER_PREFIX))) {
    throw new Error("WORKSPHERE_WORKER_DATABASE_URL must not contain TLS query parameters.");
  }

  let ca;
  if (caCertPath !== null && caCertPath !== undefined && caCertPath !== "") {
    if (typeof caCertPath !== "string" || !path.isAbsolute(caCertPath)) {
      throw new Error("WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH must be an absolute path.");
    }
    try {
      ca = await readFile(caCertPath);
    } catch {
      throw new Error("WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH must identify a readable CA bundle.");
    }
    if (ca.length === 0) {
      throw new Error("WORKSPHERE_WORKER_DATABASE_CA_CERT_PATH must identify a non-empty CA bundle.");
    }
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  return Object.freeze({
    connectionString: url.toString(),
    ssl: Object.freeze({
      rejectUnauthorized: true,
      servername: hostname,
      ...(ca ? { ca } : {})
    })
  });
}
