import pg from "pg";
import { readFile } from "node:fs/promises";
import { env } from "../config/env.js";
import { createPostgresPoolOptions } from "./pool-config.js";

const { Pool } = pg;

let databaseCaCertificate;
if (env.databaseUrl && env.databaseCaCertPath) {
  try {
    databaseCaCertificate = await readFile(env.databaseCaCertPath, "utf8");
  } catch {
    throw new Error("Configured PostgreSQL CA certificate could not be loaded.");
  }
}

export const pool = env.databaseUrl
  ? new Pool(createPostgresPoolOptions(env.databaseUrl, {
      nodeEnv: env.nodeEnv,
      caCertificate: databaseCaCertificate
    }))
  : null;

if (pool) {
  pool.on("error", () => {
    console.error("Unexpected PostgreSQL pool error");
  });
}

export async function checkDatabase() {
  if (!pool) {
    throw new Error("DATABASE_URL is not configured");
  }
  let result;
  try {
    result = await pool.query("SELECT current_user AS role_name");
  } catch {
    throw new Error("The API database connection is unavailable.");
  }
  if (result.rows[0]?.role_name !== "worksphere_app") {
    throw new Error("The API database connection must authenticate as worksphere_app.");
  }
}
