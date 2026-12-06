import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checksumMigration } from "../../src/db/migration-runner.js";
import { verifyDatabaseIdentity } from "../../src/db/destination-identity.js";
import { withTenantContext } from "../../src/db/tenant-context.js";
import { createProject, createMilestone, updateProject, updateMilestone, getProject } from "../../src/projects/service.js";
import { createTask, updateTask, addTaskComment, listTaskComments, listTaskActivity } from "../../src/tasks/service.js";
import { InputValidationError } from "../../src/tasks/validation.js";
import { TaskForbiddenError, TaskNotFoundError, TaskVersionConflictError } from "../../src/tasks/authorization.js";
import { resolveTaskIntegrationTargets } from "../task-management-integration-safety.js";
import {
  buildTaskFixtureCleanupOperations, createTaskFixtureLedger, rememberTaskFixture
} from "../task-management-fixture-cleanup.js";

const enabled = process.env.WORKSPHERE_RUN_TASK_INTEGRATION === "1";
const localTest = enabled ? test : (name, callback) => test(name, {
  skip: "set WORKSPHERE_RUN_TASK_INTEGRATION=1 only after separately provisioning and approving an empty disposable task-test database"
}, callback);

localTest("task management enforces tenant, field, version, cycle, activity, and outbox boundaries", async () => {
  const target = await resolveTaskIntegrationTargets({
    appUrl: process.env.WORKSPHERE_TASK_TEST_DATABASE_URL,
    migratorUrl: process.env.WORKSPHERE_TASK_TEST_MIGRATOR_DATABASE_URL
  });
  const migrationPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database/migrations/0006_task_management.sql");
  const migrationChecksum = checksumMigration(await readFile(migrationPath, "utf8"));
  const fixtures = createTaskFixtureLedger();
  let rawAppPool;
  let rawAdminPool;
  let appPool;
  let adminPool;
  let targetVerified = false;
  let primaryFailure;
  try {
    const { Pool } = pg;
    rawAppPool = new Pool({ ...target.appConfig, max: 4 });
    rawAdminPool = new Pool({ ...target.migratorConfig, max: 1 });
    appPool = identityCheckedPool(rawAppPool, target.appIdentity);
    adminPool = identityCheckedPool(rawAdminPool, target.migratorIdentity);

    const history = await queryVerified(adminPool, `
      SELECT checksum FROM worksphere_meta.schema_migrations WHERE version = $1
    `, ["0006"]);
    assert.equal(history.rowCount, 1, "migration 0006 must be applied separately before this suite");
    assert.equal(history.rows[0].checksum.trim(), migrationChecksum,
      "the recorded migration 0006 checksum must match this local source before fixtures are written");

    const serverVersion = await queryVerified(adminPool, `
      SELECT pg_catalog.current_setting('server_version_num')::integer AS server_version_num
    `);
    assert.ok(serverVersion.rows[0].server_version_num >= 170000 && serverVersion.rows[0].server_version_num < 180000,
      "task integration tests require PostgreSQL 17");

    const roleAudit = await queryVerified(adminPool, `
      SELECT role.rolname, role.rolcanlogin, role.rolsuper, role.rolcreatedb,
             role.rolcreaterole, role.rolinherit, role.rolbypassrls, role.rolreplication
      FROM pg_catalog.pg_roles AS role
      WHERE role.rolname = ANY($1::text[])
      ORDER BY role.rolname
    `, [["worksphere_app", "worksphere_authn", "worksphere_migrator"]]);
    assert.equal(roleAudit.rowCount, 3);
    for (const role of roleAudit.rows) {
      assert.equal(role.rolcanlogin, true);
      for (const attribute of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolinherit", "rolbypassrls", "rolreplication"]) {
        assert.equal(role[attribute], false, `${role.rolname} must not have ${attribute}`);
      }
    }
    const memberships = await queryVerified(adminPool, `
      SELECT 1
      FROM pg_catalog.pg_auth_members AS membership
      WHERE membership.member = ANY(
        SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])
      ) OR membership.roleid = ANY(
        SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])
      )
      LIMIT 1
    `, [["worksphere_app", "worksphere_authn", "worksphere_migrator"]]);
    assert.equal(memberships.rowCount, 0, "WorkSphere runtime and migrator roles must have no memberships");
    const tableSecurity = await queryVerified(adminPool, `
      SELECT relation.relname, relation.relrowsecurity, relation.relforcerowsecurity,
             owner.rolname AS owner_name
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      JOIN pg_catalog.pg_roles AS owner ON owner.oid = relation.relowner
      WHERE namespace.nspname = 'public'
        AND relation.relname = ANY($1::text[])
      ORDER BY relation.relname
    `, [["projects", "project_milestones", "tasks", "task_comments", "task_activity", "notification_outbox"]]);
    assert.equal(tableSecurity.rowCount, 6);
    for (const relation of tableSecurity.rows) {
      assert.equal(relation.relrowsecurity, true, `${relation.relname} must enable RLS`);
      assert.equal(relation.relforcerowsecurity, true, `${relation.relname} must FORCE RLS`);
      assert.equal(relation.owner_name, "worksphere_migrator");
    }
    const appPrivileges = await queryVerified(adminPool, `
      SELECT
        pg_catalog.has_table_privilege('worksphere_app', 'public.task_activity', 'UPDATE') AS activity_update,
        pg_catalog.has_table_privilege('worksphere_app', 'public.task_activity', 'DELETE') AS activity_delete,
        pg_catalog.has_table_privilege('worksphere_app', 'public.notification_outbox', 'SELECT') AS outbox_select,
        pg_catalog.has_table_privilege('worksphere_app', 'public.notification_outbox', 'INSERT') AS outbox_insert
    `);
    assert.deepEqual(appPrivileges.rows[0], {
      activity_update: false, activity_delete: false, outbox_select: false, outbox_insert: false
    });
    const dataCounts = await queryVerified(adminPool, `
      SELECT
        (SELECT pg_catalog.count(*) FROM public.organizations) AS organizations,
        (SELECT pg_catalog.count(*) FROM public.users) AS users,
        (SELECT pg_catalog.count(*) FROM public.organization_memberships) AS memberships,
        (SELECT pg_catalog.count(*) FROM public.user_sessions) AS sessions,
        (SELECT pg_catalog.count(*) FROM public.projects) AS projects,
        (SELECT pg_catalog.count(*) FROM public.project_milestones) AS milestones,
        (SELECT pg_catalog.count(*) FROM public.tasks) AS tasks,
        (SELECT pg_catalog.count(*) FROM public.task_comments) AS comments,
        (SELECT pg_catalog.count(*) FROM public.task_activity) AS activity,
        (SELECT pg_catalog.count(*) FROM public.notification_outbox) AS outbox
    `);
    assert.ok(Object.values(dataCounts.rows[0]).every((count) => count === "0" || count === 0),
      "refusing fixture writes unless all WorkSphere business tables in the dedicated disposable database are empty");
    targetVerified = true;

    const fixture = await createFixtures(adminPool, fixtures);
    const ownerAuth = fixture.owner.auth;
    const managerAuth = fixture.manager.auth;
    const memberAuth = fixture.member.auth;
    const otherOrgAuth = fixture.otherOwner.auth;

    const project = await createProject(appPool, ownerAuth, fixture.orgA, { name: "Integration project" });
    rememberTaskFixture(fixtures, "projects", { id: project.id, organizationId: fixture.orgA });
    const projectId = project.id;
    const milestone = await createMilestone(appPool, ownerAuth, fixture.orgA, projectId, {
      name: "First milestone", dueDate: "2027-01-15"
    });
    rememberTaskFixture(fixtures, "milestones", { id: milestone.id, organizationId: fixture.orgA, projectId });
    const assignedTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, {
      title: "Assigned task", milestoneId: milestone.id, assigneeUserId: fixture.member.id
    });
    rememberTaskFixture(fixtures, "tasks", { id: assignedTask.id, organizationId: fixture.orgA, projectId });

    const assignedRemovalTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, {
      title: "Membership removal guard", assigneeUserId: fixture.removableMember.id
    });
    rememberTaskFixture(fixtures, "tasks", { id: assignedRemovalTask.id, organizationId: fixture.orgA, projectId });
    await assert.rejects(queryVerified(adminPool, `
      DELETE FROM public.organization_memberships
      WHERE organization_id = $1 AND user_id = $2
    `, [fixture.orgA, fixture.removableMember.id]),
    (error) => error.code === "23503" && error.constraint === "tasks_assignee_membership_fk",
    "an assigned member cannot be removed through an implicit assignee SET NULL action");
    const explicitlyUnassigned = await updateTask(appPool, managerAuth, fixture.orgA, assignedRemovalTask.id, {
      expectedVersion: 1, assigneeUserId: null
    });
    assert.equal(explicitlyUnassigned.version, 2);
    const unassignmentEvent = await queryVerified(adminPool, `
      SELECT actor_user_id, event_data->'assigneeUserId' AS assignee_change
      FROM public.task_activity WHERE task_id = $1 AND task_version = $2
    `, [assignedRemovalTask.id, explicitlyUnassigned.version]);
    assert.equal(unassignmentEvent.rows[0].actor_user_id, fixture.manager.id);
    assert.deepEqual(unassignmentEvent.rows[0].assignee_change, {
      before: fixture.removableMember.id, after: null
    }, "task unassignment must be explicitly authorized and actor-attributed before membership removal");
    await queryVerified(adminPool, `
      DELETE FROM public.organization_memberships
      WHERE organization_id = $1 AND user_id = $2
    `, [fixture.orgA, fixture.removableMember.id]);

    const lifecycleProject = await createProject(appPool, ownerAuth, fixture.orgA, { name: "Archive lifecycle project" });
    rememberTaskFixture(fixtures, "projects", { id: lifecycleProject.id, organizationId: fixture.orgA });
    const lifecycleMilestone = await createMilestone(appPool, ownerAuth, fixture.orgA, lifecycleProject.id, {
      name: "Archived child milestone"
    });
    rememberTaskFixture(fixtures, "milestones", {
      id: lifecycleMilestone.id, projectId: lifecycleProject.id, organizationId: fixture.orgA
    });
    const milestoneEditTask = await createTask(appPool, managerAuth, fixture.orgA, lifecycleProject.id, {
      title: "Edit blocked by archived milestone", milestoneId: lifecycleMilestone.id
    });
    rememberTaskFixture(fixtures, "tasks", { id: milestoneEditTask.id, organizationId: fixture.orgA, projectId: lifecycleProject.id });
    const milestoneRestoreTask = await createTask(appPool, managerAuth, fixture.orgA, lifecycleProject.id, {
      title: "Restore blocked by archived milestone", milestoneId: lifecycleMilestone.id
    });
    rememberTaskFixture(fixtures, "tasks", { id: milestoneRestoreTask.id, organizationId: fixture.orgA, projectId: lifecycleProject.id });
    const projectArchiveTask = await createTask(appPool, managerAuth, fixture.orgA, lifecycleProject.id, {
      title: "Archive blocked by archived project"
    });
    rememberTaskFixture(fixtures, "tasks", { id: projectArchiveTask.id, organizationId: fixture.orgA, projectId: lifecycleProject.id });
    const projectRestoreTask = await createTask(appPool, managerAuth, fixture.orgA, lifecycleProject.id, {
      title: "Restore blocked by archived project"
    });
    rememberTaskFixture(fixtures, "tasks", { id: projectRestoreTask.id, organizationId: fixture.orgA, projectId: lifecycleProject.id });

    const archivedMilestoneTask = await updateTask(appPool, managerAuth, fixture.orgA, milestoneRestoreTask.id, {
      expectedVersion: 1, archived: true
    });
    assert.equal(archivedMilestoneTask.version, 2);
    await updateTask(appPool, managerAuth, fixture.orgA, projectRestoreTask.id, {
      expectedVersion: 1, archived: true
    });
    await updateMilestone(appPool, managerAuth, fixture.orgA, lifecycleProject.id, lifecycleMilestone.id, { archived: true });

    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, milestoneEditTask.id, {
      expectedVersion: 1, title: "must not edit under archived milestone"
    }), InputValidationError, "editing a task in an archived milestone is rejected");
    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, milestoneEditTask.id, {
      expectedVersion: 1, milestoneId: null
    }), InputValidationError, "a task cannot be detached from an archived milestone through the service");
    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, milestoneRestoreTask.id, {
      expectedVersion: 2, archived: false
    }), InputValidationError, "restoring a task in an archived milestone is rejected");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET status = 'blocked'
      WHERE organization_id = $1 AND id = $2
    `, [fixture.orgA, milestoneEditTask.id])),
    (error) => error.code === "23514" && error.constraint === "tasks_active_milestone",
    "direct application SQL cannot update a task whose milestone is archived");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET milestone_id = NULL
      WHERE organization_id = $1 AND id = $2
    `, [fixture.orgA, milestoneEditTask.id])),
    (error) => error.code === "23514" && error.constraint === "tasks_active_milestone",
    "direct application SQL cannot detach a task from an archived milestone");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET archived_at = NULL
      WHERE organization_id = $1 AND id = $2
    `, [fixture.orgA, milestoneRestoreTask.id])),
    (error) => error.code === "23514" && error.constraint === "tasks_active_milestone",
    "direct application SQL cannot restore a task whose milestone is archived");

    await updateProject(appPool, managerAuth, fixture.orgA, lifecycleProject.id, { archived: true });
    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, projectArchiveTask.id, {
      expectedVersion: 1, title: "must not edit under archived project"
    }), InputValidationError, "editing a task in an archived project is rejected");
    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, projectArchiveTask.id, {
      expectedVersion: 1, archived: true
    }), InputValidationError, "archiving a task in an archived project is rejected");
    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, projectRestoreTask.id, {
      expectedVersion: 2, archived: false
    }), InputValidationError, "restoring a task in an archived project is rejected");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      INSERT INTO public.project_milestones (organization_id, project_id, name, created_by)
      VALUES ($1, $2, 'Direct milestone under archived project', $3)
    `, [fixture.orgA, lifecycleProject.id, fixture.manager.id])),
    (error) => error.code === "23514" && error.constraint === "milestones_active_project",
    "database lifecycle validation rejects direct milestone creation under an archived project");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      INSERT INTO public.tasks (organization_id, project_id, title, created_by)
      VALUES ($1, $2, 'Direct task under archived project', $3)
    `, [fixture.orgA, lifecycleProject.id, fixture.manager.id])),
    (error) => error.code === "23514" && error.constraint === "tasks_active_project",
    "database lifecycle validation rejects direct task creation under an archived project");

    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET status = 'blocked'
      WHERE organization_id = $1 AND id = $2
    `, [fixture.orgA, projectArchiveTask.id])),
    (error) => error.code === "23514" && error.constraint === "tasks_active_project",
    "direct application SQL cannot update a task in an archived project");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET archived_at = NULL
      WHERE organization_id = $1 AND id = $2
    `, [fixture.orgA, projectRestoreTask.id])),
    (error) => error.code === "23514" && error.constraint === "tasks_active_project",
    "direct application SQL cannot restore a task in an archived project");

    await updateProject(appPool, managerAuth, fixture.orgA, lifecycleProject.id, { archived: false });
    const lifecycleState = await queryVerified(adminPool, `
      SELECT project.archived_at AS project_archived_at, milestone.archived_at AS milestone_archived_at,
             milestone_task.archived_at AS task_archived_at
      FROM public.projects AS project
      JOIN public.project_milestones AS milestone ON milestone.project_id = project.id
      JOIN public.tasks AS milestone_task ON milestone_task.id = $3
        AND milestone_task.project_id = project.id
        AND milestone_task.organization_id = project.organization_id
      WHERE project.id = $1 AND milestone.id = $2
    `, [lifecycleProject.id, lifecycleMilestone.id, milestoneRestoreTask.id]);
    assert.equal(lifecycleState.rows[0].project_archived_at, null);
    assert.notEqual(lifecycleState.rows[0].milestone_archived_at, null,
      "restoring a project must not silently restore a child milestone archived explicitly");
    assert.notEqual(lifecycleState.rows[0].task_archived_at, null,
      "restoring a project must not silently restore an archived task");
    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, milestoneRestoreTask.id, {
      expectedVersion: 2, archived: false
    }), InputValidationError, "restoring a task remains blocked until its milestone is explicitly restored");
    await updateMilestone(appPool, managerAuth, fixture.orgA, lifecycleProject.id, lifecycleMilestone.id, { archived: false });
    const restoredMilestoneTask = await updateTask(appPool, managerAuth, fixture.orgA, milestoneRestoreTask.id, {
      expectedVersion: 2, archived: false
    });
    assert.equal(restoredMilestoneTask.version, 3);

    await assert.rejects(getProject(appPool, otherOrgAuth, fixture.orgA, projectId), TaskNotFoundError,
      "a member of another organization must not learn that this project exists");
    await assert.rejects(updateTask(appPool, otherOrgAuth, fixture.orgA, assignedTask.id, {
      expectedVersion: 1, status: "blocked"
    }), TaskNotFoundError, "a different tenant cannot update the task or learn that it exists");
    const crossTenantRead = await withTenantContext(appPool, {
      sessionTokenHash: otherOrgAuth.sessionTokenHash, organizationId: fixture.orgB
    }, (client) => client.query(
      "SELECT id FROM public.tasks WHERE organization_id = $1 AND id = $2",
      [fixture.orgA, assignedTask.id]
    ));
    assert.equal(crossTenantRead.rowCount, 0);

    const comment = await addTaskComment(appPool, memberAuth, fixture.orgA, assignedTask.id, {
      body: "A tenant-scoped comment"
    });
    rememberTaskFixture(fixtures, "comments", { id: comment.id, taskId: assignedTask.id, organizationId: fixture.orgA });
    assert.equal(comment.authorUserId, fixture.member.id);
    const comments = await listTaskComments(appPool, managerAuth, fixture.orgA, assignedTask.id, { limit: "10" });
    assert.equal(comments.items.some((item) => item.id === comment.id), true);

    const forgedContext = await withTenantContext(appPool, {
      sessionTokenHash: otherOrgAuth.sessionTokenHash, organizationId: fixture.orgB
    }, async (client) => {
      await client.query("SELECT pg_catalog.set_config('app.current_user_id', $1, true)", [fixture.owner.id]);
      const actor = await client.query("SELECT worksphere_auth.current_actor_id() AS actor_id");
      const data = await client.query("SELECT id FROM public.projects WHERE id = $1", [projectId]);
      return { actorId: actor.rows[0].actor_id, rowCount: data.rowCount };
    });
    assert.equal(forgedContext.actorId, fixture.otherOwner.id);
    assert.equal(forgedContext.rowCount, 0);

    const contextless = await queryVerified(appPool,
      "SELECT id FROM public.projects WHERE organization_id = $1", [fixture.orgA]);
    assert.equal(contextless.rowCount, 0, "missing transaction identity/tenant context must reveal no rows");

    const memberUpdate = await updateTask(appPool, memberAuth, fixture.orgA, assignedTask.id, {
      expectedVersion: 1, status: "in_progress"
    });
    assert.equal(memberUpdate.version, 2);
    const managerUpdate = await updateTask(appPool, managerAuth, fixture.orgA, assignedTask.id, {
      expectedVersion: 2, title: "Revised task", description: "sensitive description text"
    });
    assert.equal(managerUpdate.version, 3);
    await assert.rejects(updateTask(appPool, memberAuth, fixture.orgA, assignedTask.id, {
      expectedVersion: 3, title: "member cannot rename"
    }), TaskForbiddenError);
    await assert.rejects(updateTask(appPool, fixture.unassignedMember.auth, fixture.orgA, assignedTask.id, {
      expectedVersion: 3, status: "done"
    }), TaskForbiddenError);

    const databaseGuardTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, {
      title: "Database role guard", assigneeUserId: fixture.member.id
    });
    rememberTaskFixture(fixtures, "tasks", { id: databaseGuardTask.id, organizationId: fixture.orgA, projectId });
    const directMemberStatus = await withTenantContext(appPool, {
      sessionTokenHash: memberAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET status = 'in_progress'
      WHERE organization_id = $1 AND id = $2 AND version = $3
      RETURNING version
    `, [fixture.orgA, databaseGuardTask.id, 1]));
    assert.equal(directMemberStatus.rows[0].version, "2",
      "database policy permits an assigned member's status-only direct SQL update and increments version");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: memberAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET title = 'forged direct title'
      WHERE organization_id = $1 AND id = $2 AND version = $3
    `, [fixture.orgA, databaseGuardTask.id, 2])),
    (error) => error.code === "42501", "the database trigger blocks a member's unauthorized direct field update");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: memberAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      INSERT INTO public.projects (organization_id, name, created_by)
      VALUES ($1, 'forbidden member project', $2)
    `, [fixture.orgA, fixture.member.id])),
    (error) => error.code === "42501", "the database policy blocks member project creation outside the service layer");
    const directMemberProjectUpdate = await withTenantContext(appPool, {
      sessionTokenHash: memberAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.projects SET name = 'forbidden member edit'
      WHERE organization_id = $1 AND id = $2 RETURNING id
    `, [fixture.orgA, projectId]));
    assert.equal(directMemberProjectUpdate.rowCount, 0,
      "RLS exposes no project row to a member performing an unauthorized direct update");

    const rootTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, { title: "Cycle root" });
    rememberTaskFixture(fixtures, "tasks", { id: rootTask.id, organizationId: fixture.orgA, projectId });
    const childTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, {
      title: "Cycle child", parentTaskId: rootTask.id
    });
    rememberTaskFixture(fixtures, "tasks", { id: childTask.id, organizationId: fixture.orgA, projectId });
    await assert.rejects(updateTask(appPool, managerAuth, fixture.orgA, rootTask.id, {
      expectedVersion: 1, parentTaskId: childTask.id
    }), InputValidationError, "an indirect parent cycle must be rejected by PostgreSQL");

    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      UPDATE public.tasks SET version = version + 2
      WHERE organization_id = $1 AND id = $2
    `, [fixture.orgA, rootTask.id])), (error) => error.code === "42501",
    "the runtime role cannot write task versions directly");

    const concurrentTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, { title: "Concurrent task" });
    rememberTaskFixture(fixtures, "tasks", { id: concurrentTask.id, organizationId: fixture.orgA, projectId });
    const concurrent = await Promise.allSettled([
      updateTask(appPool, managerAuth, fixture.orgA, concurrentTask.id, { expectedVersion: 1, status: "in_progress" }),
      updateTask(appPool, managerAuth, fixture.orgA, concurrentTask.id, { expectedVersion: 1, status: "blocked" })
    ]);
    assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(concurrent.filter((result) => result.status === "rejected" && result.reason instanceof TaskVersionConflictError).length, 1);

    const rollbackTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, {
      title: "Atomic rollback task", assigneeUserId: fixture.member.id
    });
    rememberTaskFixture(fixtures, "tasks", { id: rollbackTask.id, organizationId: fixture.orgA, projectId });
    const beforeRollback = await queryVerified(adminPool, `
      SELECT task.version, task.status,
             (SELECT count(*)::integer FROM public.task_activity WHERE task_id = task.id) AS activity_count,
             (SELECT count(*)::integer FROM public.notification_outbox WHERE task_id = task.id) AS outbox_count
      FROM public.tasks AS task WHERE task.id = $1
    `, [rollbackTask.id]);
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, async (client) => {
      await client.query(`
        UPDATE public.tasks SET status = 'blocked'
        WHERE organization_id = $1 AND id = $2 AND version = $3
      `, [fixture.orgA, rollbackTask.id, 1]);
      throw new Error("force the surrounding task transaction to roll back after database activity and outbox triggers");
    }), /force the surrounding task transaction/);
    const afterRollback = await queryVerified(adminPool, `
      SELECT task.version, task.status,
             (SELECT count(*)::integer FROM public.task_activity WHERE task_id = task.id) AS activity_count,
             (SELECT count(*)::integer FROM public.notification_outbox WHERE task_id = task.id) AS outbox_count
      FROM public.tasks AS task WHERE task.id = $1
    `, [rollbackTask.id]);
    assert.deepEqual(afterRollback.rows[0], beforeRollback.rows[0],
      "task state and trigger-generated activity must roll back with a failed outbox insert");

    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query("UPDATE public.task_activity SET event_data = '{}'::jsonb WHERE task_id = $1", [assignedTask.id])),
    (error) => error.code === "42501", "the application role cannot update append-only activity");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query("DELETE FROM public.task_activity WHERE task_id = $1", [assignedTask.id])),
    (error) => error.code === "42501", "the application role cannot delete append-only activity");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query("SELECT id FROM public.notification_outbox LIMIT 1")),
    (error) => error.code === "42501", "the API role cannot read worker-owned outbox state");
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: managerAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      INSERT INTO public.notification_outbox
        (organization_id, task_id, project_id, recipient_user_id, created_by_user_id,
         idempotency_key, event_type, task_version, event_data)
      VALUES ($1, $2, $3, $4, $5, $6, 'task.assigned', 1, '{}'::jsonb)
    `, [fixture.orgA, assignedTask.id, projectId, fixture.member.id, fixture.manager.id, `forged:${randomUUID()}`])),
    (error) => error.code === "42501", "the API role cannot manufacture outbox events directly");

    const archivedTask = await createTask(appPool, managerAuth, fixture.orgA, projectId, { title: "Archived comment guard" });
    rememberTaskFixture(fixtures, "tasks", { id: archivedTask.id, organizationId: fixture.orgA, projectId });
    await updateTask(appPool, managerAuth, fixture.orgA, archivedTask.id, { expectedVersion: 1, archived: true });
    await assert.rejects(withTenantContext(appPool, {
      sessionTokenHash: memberAuth.sessionTokenHash, organizationId: fixture.orgA
    }, (client) => client.query(`
      INSERT INTO public.task_comments (organization_id, project_id, task_id, author_user_id, body)
      VALUES ($1, $2, $3, $4, 'Direct comment on archived task')
    `, [fixture.orgA, projectId, archivedTask.id, fixture.member.id])),
    (error) => error.code === "23514" && error.constraint === "comments_active_task",
    "database lifecycle validation rejects comments on archived tasks even through direct SQL");

    const activityPage = await listTaskActivity(appPool, memberAuth, fixture.orgA, assignedTask.id, { limit: "100" });
    assert.ok(activityPage.items.some((event) => event.eventType === "task.created"));
    assert.ok(activityPage.items.some((event) => event.eventType === "task.updated"));
    const contentChange = activityPage.items.find((event) => event.taskVersion === 3);
    assert.deepEqual(contentChange.data.changedFields, ["title", "description"]);
    assert.deepEqual(contentChange.data.title, { before: "Assigned task", after: "Revised task" });
    assert.deepEqual(contentChange.data.description, { changed: true });
    assert.equal(JSON.stringify(contentChange.data).includes("sensitive description text"), false);
    assert.equal(Object.hasOwn(contentChange.data, "before"), false);
    assert.equal(Object.hasOwn(contentChange.data, "after"), false);
    assert.equal(typeof activityPage.nextCursor === "string" || activityPage.nextCursor === null, true);

    const reassignedAndChanged = await updateTask(appPool, managerAuth, fixture.orgA, assignedTask.id, {
      expectedVersion: 3, assigneeUserId: fixture.unassignedMember.id, status: "blocked"
    });
    assert.equal(reassignedAndChanged.version, 4);
    const combinedNotifications = await queryVerified(adminPool, `
      SELECT event_type, recipient_user_id, count(*)::integer AS copies
      FROM public.notification_outbox
      WHERE task_id = $1 AND task_version = $2
      GROUP BY event_type, recipient_user_id
      ORDER BY event_type
    `, [assignedTask.id, 4]);
    assert.deepEqual(combinedNotifications.rows, [
      { event_type: "task.assigned", recipient_user_id: fixture.unassignedMember.id, copies: 1 },
      { event_type: "task.status_changed", recipient_user_id: fixture.unassignedMember.id, copies: 1 }
    ], "one update that changes both assignment and status emits both deduplicated outbox events");
  } catch (error) {
    primaryFailure = error;
  }

  const cleanupFailures = [];
  if (targetVerified) {
    for (const collection of ["comments", "activity", "outbox"]) {
      try { await captureTaskArtifacts(adminPool, fixtures, collection); }
      catch { cleanupFailures.push(new Error(`Task integration cleanup could not enumerate exact ${collection} fixture IDs.`)); }
    }
    for (const operation of buildTaskFixtureCleanupOperations(fixtures)) {
      if (operation.params.some((values) => values.length > 0)) {
        try { await queryVerified(adminPool, operation.sql, operation.params); }
        catch { cleanupFailures.push(new Error(`Task integration cleanup failed for ${operation.label}.`)); }
      }
      if (operation.label === "task comments") {
        try { await cleanupTasksBottomUp(adminPool, fixtures.tasks); }
        catch { cleanupFailures.push(new Error("Task integration cleanup failed for tasks.")); }
      }
    }
  }

  const closeResults = await Promise.allSettled([rawAppPool?.end(), rawAdminPool?.end()].filter(Boolean));
  for (const result of closeResults) {
    if (result.status === "rejected") cleanupFailures.push(new Error("Task integration database pool did not close cleanly."));
  }
  if (primaryFailure && cleanupFailures.length) {
    throw new AggregateError([primaryFailure, ...cleanupFailures],
      "Task integration failed and one or more fixture cleanup actions also failed.");
  }
  if (primaryFailure) throw primaryFailure;
  if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "Task integration cleanup did not complete.");
});

function identityCheckedPool(pool, expectedIdentity) {
  return {
    async connect() {
      const client = await pool.connect();
      try {
        await verifyDatabaseIdentity(client, expectedIdentity);
        return client;
      } catch {
        client.release(new Error("Task integration connection identity could not be verified."));
        throw new Error("Task integration connection identity could not be verified.");
      }
    }
  };
}

async function queryVerified(pool, sql, params = []) {
  const client = await pool.connect();
  try { return await client.query(sql, params); }
  finally { client.release(); }
}

async function cleanupTasksBottomUp(pool, tasks) {
  if (tasks.length === 0) return;
  const taskIds = tasks.map(({ id }) => id);
  const organizationIds = tasks.map(({ organizationId }) => organizationId);
  for (;;) {
    const deleted = await queryVerified(pool, `
      DELETE FROM public.tasks AS task
      USING unnest($1::uuid[], $2::uuid[]) AS owned(id, organization_id)
      WHERE task.id = owned.id AND task.organization_id = owned.organization_id
        AND NOT EXISTS (
          SELECT 1 FROM public.tasks AS child
          WHERE child.parent_task_id = task.id AND child.organization_id = task.organization_id
        )
      RETURNING task.id
    `, [taskIds, organizationIds]);
    if (deleted.rowCount === 0) break;
  }
  const remaining = await queryVerified(pool, `
    SELECT task.id FROM public.tasks AS task
    JOIN unnest($1::uuid[], $2::uuid[]) AS owned(id, organization_id)
      ON task.id = owned.id AND task.organization_id = owned.organization_id
    LIMIT 1
  `, [taskIds, organizationIds]);
  if (remaining.rowCount !== 0) throw new Error("Owned task fixtures remain after leaf-first cleanup.");
}

async function captureTaskArtifacts(pool, fixtures, collection) {
  if (fixtures.tasks.length === 0) return;
  const table = collection === "comments" ? "public.task_comments" :
    collection === "activity" ? "public.task_activity" :
      collection === "outbox" ? "public.notification_outbox" : null;
  if (!table) throw new TypeError("Unknown task artifact collection.");
  const result = await queryVerified(pool, `
    SELECT id, task_id, organization_id FROM ${table}
    WHERE task_id = ANY($1::uuid[])
  `, [fixtures.tasks.map(({ id }) => id)]);
  for (const row of result.rows) rememberTaskFixture(fixtures, collection, {
    id: row.id, taskId: row.task_id, organizationId: row.organization_id
  });
}

async function createFixtures(adminPool, fixtures) {
  const marker = randomUUID();
  const orgA = await insertOrganization(adminPool, fixtures, `task-a-${marker}`, "Task Integration A");
  const orgB = await insertOrganization(adminPool, fixtures, `task-b-${marker}`, "Task Integration B");
  const owner = await insertUser(adminPool, fixtures, `task-owner-${marker}@example.test`, "Owner A");
  const manager = await insertUser(adminPool, fixtures, `task-manager-${marker}@example.test`, "Manager A");
  const member = await insertUser(adminPool, fixtures, `task-member-${marker}@example.test`, "Member A");
  const unassignedMember = await insertUser(adminPool, fixtures, `task-unassigned-${marker}@example.test`, "Unassigned A");
  const removableMember = await insertUser(adminPool, fixtures, `task-removable-${marker}@example.test`, "Removable A");
  const otherOwner = await insertUser(adminPool, fixtures, `task-owner-b-${marker}@example.test`, "Owner B");
  for (const [organizationId, userId, role] of [
    [orgA, owner.id, "owner"], [orgA, manager.id, "manager"],
    [orgA, member.id, "member"], [orgA, unassignedMember.id, "member"], [orgA, removableMember.id, "member"],
    [orgB, otherOwner.id, "owner"]
  ]) {
    rememberTaskFixture(fixtures, "memberships", { organizationId, userId });
    await queryVerified(adminPool, `
      INSERT INTO public.organization_memberships (organization_id, user_id, role)
      VALUES ($1, $2, $3::public.membership_role)
    `, [organizationId, userId, role]);
  }
  for (const user of [owner, manager, member, unassignedMember, removableMember, otherOwner]) {
    user.auth = await insertSession(adminPool, user.id, fixtures);
  }
  return { orgA, orgB, owner, manager, member, unassignedMember, removableMember, otherOwner };
}

async function insertOrganization(pool, fixtures, slug, name) {
  const id = randomUUID();
  rememberTaskFixture(fixtures, "organizations", { id, slug });
  const result = await queryVerified(pool, `
    INSERT INTO public.organizations (id, name, slug) VALUES ($1, $2, $3) RETURNING id
  `, [id, name, slug]);
  if (result.rowCount !== 1 || result.rows[0].id !== id) throw new Error("Could not confirm creation of the owned test organization.");
  return id;
}

async function insertUser(pool, fixtures, email, fullName) {
  const id = randomUUID();
  rememberTaskFixture(fixtures, "users", { id, email });
  const result = await queryVerified(pool, `
    INSERT INTO public.users (id, email, password_hash, full_name)
    VALUES ($1, $2, $3, $4) RETURNING id
  `, [id, email, "integration-test-placeholder-not-used-for-login", fullName]);
  if (result.rowCount !== 1 || result.rows[0].id !== id) throw new Error("Could not confirm creation of the owned test user.");
  return { id, email };
}

async function insertSession(pool, userId, fixtures) {
  const id = randomUUID();
  const tokenHash = randomBytes(32);
  rememberTaskFixture(fixtures, "sessions", { id, userId });
  await queryVerified(pool, `
    INSERT INTO public.user_sessions (id, user_id, token_hash, expires_at)
    VALUES ($1, $2, $3, pg_catalog.statement_timestamp() + interval '1 hour')
  `, [id, userId, tokenHash]);
  return { userId, sessionTokenHash: tokenHash.toString("hex") };
}
