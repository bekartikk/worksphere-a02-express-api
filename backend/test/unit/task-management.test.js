import test from "node:test";
import assert from "node:assert/strict";

let validation;
let authorization;
try { validation = await import("../../src/tasks/validation.js"); } catch { validation = null; }
try { authorization = await import("../../src/tasks/authorization.js"); } catch { authorization = null; }

test("project and milestone input parsers accept only documented fields", () => {
  assert.ok(validation, "task validation module must exist");
  assert.deepEqual(validation.parseProjectInput({ name: "Roadmap", description: "Q1" }), {
    name: "Roadmap", description: "Q1"
  });
  assert.throws(() => validation.parseProjectInput({ name: "Roadmap", organizationId: "forged" }), validation.InputValidationError);
  assert.deepEqual(validation.parseMilestoneInput({ name: "Beta", dueDate: "2026-12-15" }), {
    name: "Beta", description: null, dueDate: "2026-12-15", position: 0
  });
});

test("task update requires a positive expectedVersion and rejects unknown fields", () => {
  assert.ok(validation, "task validation module must exist");
  assert.deepEqual(validation.parseTaskPatch({ expectedVersion: 4, status: "in_progress" }), {
    expectedVersion: 4, fields: { status: "in_progress" }
  });
  assert.throws(() => validation.parseTaskPatch({ status: "done" }), validation.InputValidationError);
  assert.throws(() => validation.parseTaskPatch({ expectedVersion: 4, organizationId: "forged" }), validation.InputValidationError);
});

test("activity cursors are opaque, bounded and validated before querying", () => {
  assert.ok(validation, "task validation module must exist");
  const id = "84dbe291-eaec-42f2-8ca7-1a4e82559132";
  const cursor = validation.makeTimestampCursor({ id, cursor_created_at: "2026-12-01 00:00:00.123456+00" });
  assert.deepEqual(validation.parseTimestampCursor(cursor), {
    id, createdAt: "2026-12-01 00:00:00.123456+00"
  });
  assert.throws(() => validation.parseTimestampCursor("not-a-cursor"), validation.InputValidationError);
  assert.deepEqual(validation.parseListPage({ limit: "25", cursor }), {
    limit: 25, cursor: { createdAt: "2026-12-01 00:00:00.123456+00", id }
  });
  assert.throws(() => validation.parseListPage({ limit: "25", unexpected: "x" }), validation.InputValidationError);
});

test("field permissions distinguish managers from assigned members", () => {
  assert.ok(authorization, "task authorization module must exist");
  assert.deepEqual(authorization.allowedTaskFields("owner"), [
    "title", "description", "status", "priority", "milestoneId", "parentTaskId", "assigneeUserId", "dueDate", "archived"
  ]);
  assert.deepEqual(authorization.allowedTaskFields("admin"), authorization.allowedTaskFields("owner"));
  assert.deepEqual(authorization.allowedTaskFields("manager"), authorization.allowedTaskFields("owner"));
  assert.deepEqual(authorization.allowedTaskFields("member"), ["status"]);
  assert.equal(authorization.canUpdateTask({
    role: "member", actorId: "actor-1", assignedUserId: "actor-1", fields: ["status"]
  }), true);
  assert.equal(authorization.canUpdateTask({
    role: "member", actorId: "actor-1", assignedUserId: "actor-2", fields: ["status"]
  }), false);
  assert.equal(authorization.canUpdateTask({
    role: "member", actorId: "actor-1", assignedUserId: "actor-1", fields: ["title"]
  }), false);
  assert.equal(authorization.canManageProjects("member"), false);
  assert.equal(authorization.canManageProjects("manager"), true);
  assert.deepEqual(authorization.allowedTaskFields("platform_admin"), []);
});
