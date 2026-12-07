#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { runMigrations } from "./migration-runner.js";

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("MIGRATION_DATABASE_URL environment variable not set");
  process.exit(1);
}

// Optional CA path – only read inside the migration process
const caPath = process.env.MIGRATION_CA_CERT_PATH; // may be undefined
const migrationsDirectory = fileURLToPath(
  new URL("../../../database/migrations/", import.meta.url)
);

try {
  const result = await runMigrations({ connectionString: url, migrationsDirectory, remote: true, caPath });
  // success – exit 0 (no credential logging)
  process.exit(0);
} catch (err) {
  console.error("Migration failed:", err.message);
  process.exit(1);
}
