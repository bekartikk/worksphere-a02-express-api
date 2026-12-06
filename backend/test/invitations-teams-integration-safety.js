import { resolveLoopbackDatabaseConfig } from "../src/db/migration-runner.js";
import { resolveExpectedDatabaseIdentity } from "../src/db/destination-identity.js";

const DATABASE_PATTERN = /^worksphere_invite_team_test_[0-9a-f]{32}$/;

export async function resolveInvitationTeamIntegrationTargets({
  appUrl,
  migratorUrl,
  source = process.env,
  resolveConfig = resolveLoopbackDatabaseConfig
} = {}) {
  const databaseName = source.WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE;
  if (typeof databaseName !== "string" || databaseName.toLowerCase() === "worksphere_local_test" ||
      !DATABASE_PATTERN.test(databaseName)) {
    throw new Error("Invitation/team tests require a uniquely named worksphere_invite_team_test_<32-hex> database.");
  }
  const serverAddress = source.WORKSPHERE_INVITATION_TEAM_TEST_SERVER_ADDRESS;
  const serverPort = Number(source.WORKSPHERE_INVITATION_TEAM_TEST_SERVER_PORT);
  const localInstanceId = source.WORKSPHERE_INVITATION_TEAM_TEST_INSTANCE_ID;
  const appIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_app", serverAddress, serverPort, localInstanceId
  });
  const migratorIdentity = resolveExpectedDatabaseIdentity({
    databaseName, roleName: "worksphere_migrator", serverAddress, serverPort, localInstanceId
  });
  if (typeof appUrl !== "string" || !appUrl || typeof migratorUrl !== "string" || !migratorUrl) {
    throw new Error("Explicit invitation/team app and migrator URLs are required.");
  }
  const [appConfig, migratorConfig] = await Promise.all([
    resolveConfig(appUrl), resolveConfig(migratorUrl)
  ]);
  if (appConfig.database !== databaseName || migratorConfig.database !== databaseName) {
    throw new Error("Both invitation/team URLs must target the exact expected disposable database.");
  }
  if (appConfig.user !== "worksphere_app" || migratorConfig.user !== "worksphere_migrator") {
    throw new Error("Invitation/team URLs must use worksphere_app and worksphere_migrator.");
  }
  return Object.freeze({ appConfig, migratorConfig, appIdentity, migratorIdentity, databaseName });
}
