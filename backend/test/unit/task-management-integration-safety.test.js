import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTaskIntegrationTargets } from "../task-management-integration-safety.js";
import { buildTaskFixtureCleanupOperations, createTaskFixtureLedger, rememberTaskFixture } from "../task-management-fixture-cleanup.js";

const integrationPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../integration/task-management.integration.test.js");

const source = Object.freeze({
  WORKSPHERE_TASK_TEST_EXPECTED_DATABASE: `worksphere_task_test_${"a".repeat(32)}`,
  WORKSPHERE_TASK_TEST_EXPECTED_SERVER_ADDRESS: "127.0.0.1",
  WORKSPHERE_TASK_TEST_EXPECTED_SERVER_PORT: "5432",
  WORKSPHERE_TASK_TEST_EXPECTED_INSTANCE_ID: "22222222-2222-4222-8222-222222222222"
});

test("task integration target rejects worksphere_local_test before URL resolution", async () => {
  let resolutions = 0;
  await assert.rejects(resolveTaskIntegrationTargets({
    appUrl: "unused", migratorUrl: "unused",
    source: { ...source, WORKSPHERE_TASK_TEST_EXPECTED_DATABASE: "worksphere_local_test" },
    resolveConfig: async () => { resolutions++; throw new Error("must not resolve"); }
  }), /uniquely named/);
  assert.equal(resolutions, 0);
});

test("task integration target requires a unique disposable database name", async () => {
  for (const database of ["worksphere_local_test", "worksphere", "worksphere_task_test_short"]) {
    await assert.rejects(resolveTaskIntegrationTargets({
      appUrl: "unused", migratorUrl: "unused",
      source: { ...source, WORKSPHERE_TASK_TEST_EXPECTED_DATABASE: database },
      resolveConfig: async () => ({ database })
    }), /uniquely named/);
  }
});

test("task integration URLs and role expectations are pinned to app and migrator identities", async () => {
  const configs = new Map([
    ["app-url", { database: source.WORKSPHERE_TASK_TEST_EXPECTED_DATABASE, user: "worksphere_app" }],
    ["migrator-url", { database: source.WORKSPHERE_TASK_TEST_EXPECTED_DATABASE, user: "worksphere_migrator" }]
  ]);
  const result = await resolveTaskIntegrationTargets({
    appUrl: "app-url", migratorUrl: "migrator-url", source,
    resolveConfig: async (url) => configs.get(url)
  });
  assert.equal(result.databaseName, source.WORKSPHERE_TASK_TEST_EXPECTED_DATABASE);
  assert.equal(result.appIdentity.roleName, "worksphere_app");
  assert.equal(result.migratorIdentity.roleName, "worksphere_migrator");
  assert.equal(result.appIdentity.instanceMarker, result.migratorIdentity.instanceMarker);
});

test("task integration target rejects either URL when it points to a different database", async () => {
  await assert.rejects(resolveTaskIntegrationTargets({
    appUrl: "app-url", migratorUrl: "migrator-url", source,
    resolveConfig: async (url) => ({ database: url === "app-url" ? source.WORKSPHERE_TASK_TEST_EXPECTED_DATABASE : "other_db" })
  }), /exact expected disposable database/);
});

test("task integration target rejects URLs with an unexpected login role", async () => {
  await assert.rejects(resolveTaskIntegrationTargets({
    appUrl: "app-url", migratorUrl: "migrator-url", source,
    resolveConfig: async (url) => ({
      database: source.WORKSPHERE_TASK_TEST_EXPECTED_DATABASE,
      user: url === "app-url" ? "postgres" : "worksphere_migrator"
    })
  }), /exact app and migration roles/);
});

test("task fixture cleanup targets only exact IDs recorded in the ledger", () => {
  const ledger = createTaskFixtureLedger();
  rememberTaskFixture(ledger, "organizations", { id: "org-owned", slug: "unique-owned" });
  rememberTaskFixture(ledger, "users", { id: "user-owned", email: "owned@example.test" });
  rememberTaskFixture(ledger, "memberships", { organizationId: "org-owned", userId: "user-owned" });
  rememberTaskFixture(ledger, "sessions", { id: "session-owned", userId: "user-owned" });
  rememberTaskFixture(ledger, "projects", { id: "project-owned", organizationId: "org-owned" });
  rememberTaskFixture(ledger, "milestones", { id: "milestone-owned", projectId: "project-owned", organizationId: "org-owned" });
  rememberTaskFixture(ledger, "tasks", { id: "task-owned", projectId: "project-owned", organizationId: "org-owned" });
  rememberTaskFixture(ledger, "comments", { id: "comment-owned", taskId: "task-owned", organizationId: "org-owned" });
  rememberTaskFixture(ledger, "activity", { id: "activity-owned", taskId: "task-owned", organizationId: "org-owned" });
  rememberTaskFixture(ledger, "outbox", { id: "outbox-owned", taskId: "task-owned", organizationId: "org-owned" });

  const operations = buildTaskFixtureCleanupOperations(ledger);
  const allParameters = operations.flatMap((operation) => operation.params.flat());
  for (const id of ["session-owned", "project-owned", "milestone-owned", "comment-owned", "activity-owned", "outbox-owned", "user-owned", "org-owned"]) {
    assert.ok(allParameters.includes(id), `cleanup must use the exact recorded ${id}`);
  }
  assert.equal(operations.some(({ sql }) => /DELETE FROM public\.(?:tasks|projects|project_milestones|task_comments|task_activity|notification_outbox)\s+WHERE\s+organization_id/i.test(sql)), false,
    "business fixture cleanup must not delete by organization scope alone");
  assert.equal(operations.every(({ label, sql }) => /owned\(/i.test(sql) &&
    (label === "organization memberships"
      ? /membership\.organization_id\s*=\s*owned\.organization_id[\s\S]*membership\.user_id\s*=\s*owned\.user_id/i.test(sql)
      : /\.id\s*=\s*owned\.id/i.test(sql))), true,
  "each row deletion must match a recorded exact primary key or membership composite key and its parent scope");
});

test("fixture ledger deduplicates only identical returned primary keys", () => {
  const ledger = createTaskFixtureLedger();
  rememberTaskFixture(ledger, "tasks", { id: "task-1", organizationId: "org-1", projectId: "project-1" });
  rememberTaskFixture(ledger, "tasks", { id: "task-1", organizationId: "org-1", projectId: "project-1" });
  rememberTaskFixture(ledger, "tasks", { id: "task-2", organizationId: "org-1", projectId: "project-1" });
  assert.deepEqual(ledger.tasks.map(({ id }) => id), ["task-1", "task-2"]);
});

test("gated PostgreSQL test contains membership and archived-resource regression assertions", async () => {
  const source = await readFile(integrationPath, "utf8");
  for (const constraint of ["tasks_assignee_membership_fk", "milestones_active_project", "tasks_active_project", "tasks_active_milestone", "comments_active_task"]) {
    assert.ok(source.includes(constraint), `the gated PostgreSQL test must check ${constraint}`);
  }
  for (const lifecycleCase of [
    "editing a task in an archived project is rejected",
    "archiving a task in an archived project is rejected",
    "restoring a task in an archived project is rejected",
    "editing a task in an archived milestone is rejected",
    "a task cannot be detached from an archived milestone through the service",
    "restoring a task in an archived milestone is rejected",
    "direct application SQL cannot update a task in an archived project",
    "direct application SQL cannot update a task whose milestone is archived",
    "direct application SQL cannot detach a task from an archived milestone",
    "direct application SQL cannot restore a task whose milestone is archived"
  ]) {
    assert.ok(source.includes(lifecycleCase), `the gated PostgreSQL test must cover ${lifecycleCase}`);
  }
  assert.ok(source.includes("restoring a project must not silently restore a child milestone archived explicitly"));
  assert.ok(source.includes("task unassignment must be explicitly authorized and actor-attributed"));
});
