import { fileURLToPath } from "node:url";
import { runMigrations } from "./migration-runner.js";

const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) {
  throw new Error("Set MIGRATION_DATABASE_URL to a local PostgreSQL URL before migrating.");
}

const migrationsDirectory = fileURLToPath(
  new URL("../../../database/migrations/", import.meta.url)
);

try {
  const result = await runMigrations({ connectionString, migrationsDirectory });
  console.log(`Migrations complete: ${result.applied.length} applied, ${result.skipped.length} already current.`);
} catch (error) {
  console.error(`Migration run stopped: ${error.message}`);
  process.exitCode = 1;
}
