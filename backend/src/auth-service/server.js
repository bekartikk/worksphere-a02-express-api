import pg from "pg";
import { readFile } from "node:fs/promises";
import { createPostgresPoolOptions } from "../db/pool-config.js";
import { createAuthServiceApp } from "./app.js";
import { resolveAuthServiceConfig } from "./config.js";

const { Pool } = pg;
let config;
try {
  config = resolveAuthServiceConfig();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

let pool;
try {
  let databaseCaCertificate;
  if (config.databaseCaCertPath) databaseCaCertificate = await readFile(config.databaseCaCertPath, "utf8");
  pool = new Pool(createPostgresPoolOptions(config.databaseUrl, {
    nodeEnv: config.nodeEnv,
    caCertificate: databaseCaCertificate
  }));
} catch {
  console.error("Authentication service startup blocked: PostgreSQL TLS configuration is invalid.");
  config.ticketKey.fill(0);
  process.exit(1);
}
pool.on("error", () => console.error("Unexpected authentication database pool error"));
try {
  const result = await pool.query("SELECT current_database() AS database_name, current_user AS role_name");
  if (result.rows[0]?.role_name !== "worksphere_authn" || result.rows[0]?.database_name !== config.expectedDatabase) {
    throw new Error("Authentication database identity mismatch.");
  }
} catch {
  console.error("Authentication service startup blocked: configure WORKSPHERE_AUTH_DATABASE_URL for worksphere_authn.");
  await pool.end().catch(() => {});
  config.ticketKey.fill(0);
  process.exit(1);
}

const app = createAuthServiceApp({
  pool,
  nodeEnv: config.nodeEnv,
  corsOrigins: config.corsOrigins,
  ticketKey: config.ticketKey,
  ticketKeyId: config.ticketKeyId,
  ticketAudience: config.ticketAudience,
  trustedGatewayAddresses: config.trustedGatewayAddresses,
  enableRefreshTokens: config.enableRefreshTokens
});
const server = app.listen(config.port, config.bindAddress, () => {
  console.log(`WorkSphere authentication service listening on private address ${config.bindAddress}:${config.port}`);
});

async function shutdown(signal) {
  console.log(`${signal} received; shutting down authentication service`);
  server.close(async () => {
    config.ticketKey.fill(0);
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
