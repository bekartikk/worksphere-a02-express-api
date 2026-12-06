import { resolveLoopbackDatabaseConfig } from "../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity } from "../src/db/destination-identity.js";

const FORBIDDEN_DATABASE = "worksphere_local_test";
const DISPOSABLE_DATABASE_PATTERN = /^worksphere_task_test_[0-9a-f]{32}$/;

export async function resolveTaskIntegrationTargets({
  appUrl,
  migratorUrl,
  source = process.env,
  resolveConfig = resolveLoopbackDatabaseConfig
} = {}) {
  const databaseName = source.WORKSPHERE_TASK_TEST_EXPECTED_DATABASE;
  if (typeof databaseName !== "string" || databaseName.toLowerCase() === FORBIDDEN_DATABASE ||
      !DISPOSABLE_DATABASE_PATTERN.test(databaseName)) {
    throw new Error("Task integration tests require a uniquely named worksphere_task_test_<32-hex> database.");
  }

  const serverAddress = source.WORKSPHERE_TASK_TEST_EXPECTED_SERVER_ADDRESS;
  const serverPort = Number(source.WORKSPHERE_TASK_TEST_EXPECTED_SERVER_PORT);
  const localInstanceId = source.WORKSPHERE_TASK_TEST_EXPECTED_INSTANCE_ID;
  const appIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_app", serverAddress, serverPort, localInstanceId
  });
  const migratorIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_migrator", serverAddress, serverPort, localInstanceId
  });

  if (typeof appUrl !== "string" || !appUrl || typeof migratorUrl !== "string" || !migratorUrl) {
    throw new Error("Explicit task integration app and migrator connection URLs are required.");
  }
  const [appConfig, migratorConfig] = await Promise.all([
    resolveConfig(appUrl), resolveConfig(migratorUrl)
  ]);
  if (appConfig.database !== databaseName || migratorConfig.database !== databaseName) {
    throw new Error("Both task integration URLs must target the exact expected disposable database.");
  }
  if (appConfig.user !== "worksphere_app" || migratorConfig.user !== "worksphere_migrator") {
    throw new Error("Task integration URLs must use the exact app and migration roles.");
  }

  return Object.freeze({
    appConfig,
    migratorConfig,
    appIdentity,
    migratorIdentity,
    databaseName
  });
}
