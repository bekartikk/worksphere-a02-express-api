import test from "node:test";
import assert from "node:assert/strict";
import { resolveInvitationTeamIntegrationTargets } from "../invitations-teams-integration-safety.js";

const source = Object.freeze({
  WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE: "worksphere_invite_team_test_" + "a".repeat(32),
  WORKSPHERE_INVITATION_TEAM_TEST_SERVER_ADDRESS: "127.0.0.1",
  WORKSPHERE_INVITATION_TEAM_TEST_SERVER_PORT: "5432",
  WORKSPHERE_INVITATION_TEAM_TEST_INSTANCE_ID: "22222222-2222-4222-8222-222222222222"
});

test("invitation/team target rejects worksphere_local_test before URL parsing", async () => {
  let resolutions = 0;
  await assert.rejects(resolveInvitationTeamIntegrationTargets({
    source: { ...source, WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE: "worksphere_local_test" },
    appUrl: "unused", migratorUrl: "unused",
    resolveConfig: async () => { resolutions++; throw new Error("must not resolve"); }
  }), /uniquely named/);
  assert.equal(resolutions, 0);
});

test("invitation/team target pins both URLs to the dedicated database and runtime roles", async () => {
  const configs = new Map([
    ["app", { database: source.WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE, user: "worksphere_app" }],
    ["migrator", { database: source.WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE, user: "worksphere_migrator" }]
  ]);
  const target = await resolveInvitationTeamIntegrationTargets({
    source, appUrl: "app", migratorUrl: "migrator", resolveConfig: async (url) => configs.get(url)
  });
  assert.equal(target.appIdentity.roleName, "worksphere_app");
  assert.equal(target.migratorIdentity.roleName, "worksphere_migrator");
  assert.equal(target.appIdentity.instanceMarker, target.migratorIdentity.instanceMarker);
});

test("invitation/team target rejects non-loopback endpoints, wrong database, or wrong role", async () => {
  await assert.rejects(resolveInvitationTeamIntegrationTargets({ source: { ...source,
    WORKSPHERE_INVITATION_TEAM_TEST_SERVER_ADDRESS: "192.0.2.1" }, appUrl: "a", migratorUrl: "m",
    resolveConfig: async () => ({ database: source.WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE, user: "worksphere_app" })
  }), /loopback/);
  await assert.rejects(resolveInvitationTeamIntegrationTargets({ source, appUrl: "a", migratorUrl: "m",
    resolveConfig: async (url) => ({ database: url === "a" ? source.WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE : "worksphere_local_test", user: url === "a" ? "worksphere_app" : "worksphere_migrator" })
  }), /exact expected disposable database/);
  await assert.rejects(resolveInvitationTeamIntegrationTargets({ source, appUrl: "a", migratorUrl: "m",
    resolveConfig: async (url) => ({ database: source.WORKSPHERE_INVITATION_TEAM_TEST_EXPECTED_DATABASE, user: url === "a" ? "postgres" : "worksphere_migrator" })
  }), /worksphere_app and worksphere_migrator/);
});
