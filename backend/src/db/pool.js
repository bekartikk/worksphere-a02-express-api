import pg from "pg";
import { env } from "../config/env.js";

const { Pool } = pg;

export const pool = env.databaseUrl
  ? new Pool({ connectionString: env.databaseUrl })
  : null;

if (pool) {
  pool.on("error", (error) => {
    console.error("Unexpected PostgreSQL pool error", error);
  });
}

export async function checkDatabase() {
  if (!pool) {
    throw new Error("DATABASE_URL is not configured");
  }
  await pool.query("SELECT 1");
}