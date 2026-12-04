import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.env.WORKSPHERE_MOCK_API_PORT ?? process.env.WORKSPHERE_E2E_API_PORT ?? 4311);
const cookieName = "worksphere_session_dev";
const testPassword = "e2e-test-password";
const usersByEmail = new Map([
  ["owner@example.test", { id: "user-owner", email: "owner@example.test", fullName: "Avery Owner", createdAt: "2026-01-01T00:00:00.000Z", role: "owner" }],
  ["admin@example.test", { id: "user-admin", email: "admin@example.test", fullName: "Alex Admin", createdAt: "2026-01-01T00:00:00.000Z", role: "admin" }],
  ["manager@example.test", { id: "user-manager", email: "manager@example.test", fullName: "Morgan Manager", createdAt: "2026-01-01T00:00:00.000Z", role: "manager" }],
  ["member@example.test", { id: "user-member", email: "member@example.test", fullName: "Mina Member", createdAt: "2026-01-01T00:00:00.000Z", role: "member" }],
  ["solo@example.test", { id: "user-solo", email: "solo@example.test", fullName: "Sam Solo", createdAt: "2026-01-01T00:00:00.000Z", role: null }],
  ["multi-org@example.test", {
    id: "user-multi-org",
    email: "multi-org@example.test",
    fullName: "Casey Multi Org",
    createdAt: "2026-01-01T00:00:00.000Z",
    role: "owner",
    organizations: [
      { id: "organization-first", name: "First Demo Organization", slug: "first-demo", role: "owner", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "organization-second", name: "Second Demo Organization", slug: "second-demo", role: "admin", createdAt: "2026-01-01T00:00:00.000Z" }
    ]
  }],
  ["platform-org-admin@example.test", {
    id: "user-platform-org-admin",
    email: "platform-org-admin@example.test",
    fullName: "Jordan Platform Admin",
    createdAt: "2026-01-01T00:00:00.000Z",
    role: "admin",
    platformAdmin: true,
    organizations: [{
      id: "organization-platform-admin",
      name: "Platform Admin's Organization",
      slug: "platform-admin-org",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z"
    }]
  }],
  ["platform-admin@example.test", { id: "user-platform-admin", email: "platform-admin@example.test", fullName: "Parker Platform", createdAt: "2026-01-01T00:00:00.000Z", role: null, platformAdmin: true }]
]);
const sessions = new Map();
const apiRequestPaths = [];
let nextLogoutStatus = 204;
let nextLogoutDelayMs = 0;
let nextRegistrationDelayMs = 0;

const orgProjects = new Map();
const orgMilestones = new Map();
const projectTasks = new Map();
const taskComments = new Map();
const orgTeams = new Map();
const orgInvitations = new Map();

function ensureOrgSeed(orgId) {
  const now = "2026-12-01T00:00:00.000Z";
  if (!orgProjects.has(orgId)) {
    const projectId = `proj-${orgId}-1`;
    orgProjects.set(orgId, [{
      id: projectId, organizationId: orgId, name: "Seeded Roadmap", description: "Core deliverable",
      status: "active", createdBy: "user-owner", createdAt: now, updatedAt: now, archivedAt: null
    }]);
    orgMilestones.set(projectId, [{
      id: `ms-${projectId}-1`, organizationId: orgId, projectId, name: "Phase 1", description: null,
      dueDate: "2026-12-15", position: 0, status: "active", createdBy: "user-owner", createdAt: now, updatedAt: now, archivedAt: null
    }]);
    projectTasks.set(projectId, [{
      id: `task-${orgId}-1`, organizationId: orgId, projectId, milestoneId: null, parentTaskId: null,
      title: "Assigned Member Task", description: "Update delivery status", status: "todo", priority: "high",
      assigneeUserId: "user-member", dueDate: null, version: 1, createdBy: "user-manager",
      createdAt: now, updatedAt: now, archivedAt: null
    }]);
  }
  if (!orgTeams.has(orgId)) {
    const teamId = `team-${orgId}-1`;
    orgTeams.set(orgId, [{
      id: teamId, organizationId: orgId, name: "Platform Team", description: "Core delivery",
      createdByUserId: "user-owner", createdAt: now, updatedAt: now,
      members: [{ organizationId: orgId, teamId, userId: "user-owner", role: "lead", addedByUserId: "user-owner", joinedAt: now }]
    }]);
  }
  if (!orgInvitations.has(orgId)) orgInvitations.set(orgId, []);
}

function sendJson(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error("request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function cookieToken(request) {
  const pair = request.headers.cookie?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`));
  return pair?.slice(cookieName.length + 1) ?? null;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method === "GET" && url.pathname === "/__requests") {
    sendJson(response, 200, { paths: apiRequestPaths });
    return;
  }
  if (request.method === "POST" && url.pathname === "/__requests/reset") {
    apiRequestPaths.length = 0;
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.method === "POST" && url.pathname === "/__mock/logout-failure") {
    nextLogoutStatus = 503;
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.method === "POST" && url.pathname === "/__mock/logout-delay") {
    nextLogoutDelayMs = 250;
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.method === "POST" && url.pathname === "/__mock/register-delay") {
    nextRegistrationDelayMs = 300;
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.method === "GET" && url.pathname === "/__health") {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("ok");
    return;
  }

  if (url.pathname.startsWith("/api/v1/")) apiRequestPaths.push(`${request.method} ${url.pathname}`);

  if (request.method === "POST" && url.pathname === "/api/v1/auth/register") {
    try {
      const body = await readJson(request);
      const fullName = typeof body.name === "string" ? body.name.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!fullName || fullName.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ||
          email.length > 320 || !password || Buffer.byteLength(password, "utf8") > 1024) {
        sendJson(response, 400, { error: { code: "VALIDATION_ERROR", message: "Name, email, or password is invalid" } });
        return;
      }
      if (usersByEmail.has(email)) {
        sendJson(response, 409, { error: { code: "REGISTRATION_UNAVAILABLE", message: "Unable to register with these details" } });
        return;
      }

      const delayMs = nextRegistrationDelayMs;
      nextRegistrationDelayMs = 0;
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));

      const user = {
        id: `user-${randomBytes(8).toString("hex")}`,
        email,
        fullName,
        createdAt: new Date().toISOString(),
        role: null
      };
      usersByEmail.set(email, user);
      const token = randomBytes(32).toString("base64url");
      sessions.set(token, user);
      response.setHeader("set-cookie", `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax`);
      sendJson(response, 201, { user: { id: user.id, email: user.email, fullName: user.fullName, createdAt: user.createdAt } });
    } catch {
      sendJson(response, 400, { error: { code: "VALIDATION_ERROR", message: "Request could not be processed" } });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/v1/auth/login") {
    try {
      const body = await readJson(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const user = usersByEmail.get(email);
      if (!user || body.password !== testPassword) {
        sendJson(response, 401, { error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
        return;
      }
      const token = randomBytes(32).toString("base64url");
      sessions.set(token, user);
      response.setHeader("set-cookie", `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax`);
      sendJson(response, 200, { user: { id: user.id, email: user.email, fullName: user.fullName, createdAt: user.createdAt } });
    } catch {
      sendJson(response, 400, { error: { code: "VALIDATION_ERROR", message: "Request could not be processed" } });
    }
    return;
  }

  const token = cookieToken(request);
  const user = token ? sessions.get(token) : null;

  if (request.method === "GET" && url.pathname === "/api/v1/auth/me") {
    if (!user) {
      sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Please sign in" } });
      return;
    }
    sendJson(response, 200, { user: { id: user.id, email: user.email, fullName: user.fullName, createdAt: user.createdAt } });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/v1/organizations") {
    if (!user) {
      sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Please sign in" } });
      return;
    }
    if (!user.role) {
      sendJson(response, 200, { organizations: [] });
      return;
    }
    sendJson(response, 200, { organizations: user.organizations ?? [{
      id: `organization-${user.role}`,
      name: "Orion Demo Organization",
      slug: "orion-demo",
      role: user.role,
      createdAt: "2026-01-01T00:00:00.000Z"
    }] });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/v1/platform/me") {
    if (!user) {
      sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Please sign in" } });
      return;
    }
    if (user.platformAdmin) {
      sendJson(response, 200, { platformAdmin: true });
      return;
    }
    sendJson(response, 403, { error: { code: "FORBIDDEN", message: "Access denied" } });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/v1/auth/logout") {
    const delayMs = nextLogoutDelayMs;
    nextLogoutDelayMs = 0;
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));

    const status = nextLogoutStatus;
    nextLogoutStatus = 204;
    if (status === 503) {
      response.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
      });
      response.end(JSON.stringify({ error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Authentication is temporarily unavailable" } }));
      return;
    }

    if (token) sessions.delete(token);
    response.writeHead(204, {
      "set-cookie": `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      "cache-control": "no-store"
    });
    response.end();
    return;
  }

  if (url.pathname.startsWith("/api/v1/organizations/")) {
    if (!user) {
      sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Please sign in" } });
      return;
    }
    const parts = url.pathname.slice("/api/v1/organizations/".length).split("/");
    const orgId = decodeURIComponent(parts[0] ?? "");
    ensureOrgSeed(orgId);
    const resource = parts[1] ?? "";
    const now = new Date().toISOString();

    if (resource === "projects") {
      const projects = orgProjects.get(orgId);
      if (parts.length === 2 && request.method === "GET") {
        sendJson(response, 200, { projects: projects.filter((p) => !p.archivedAt) });
        return;
      }
      if (parts.length === 2 && request.method === "POST") {
        const body = await readJson(request);
        const created = {
          id: `proj-${randomBytes(4).toString("hex")}`, organizationId: orgId,
          name: String(body.name ?? "").trim(), description: body.description ?? null,
          status: "active", createdBy: user.id, createdAt: now, updatedAt: now, archivedAt: null
        };
        projects.push(created);
        projectTasks.set(created.id, []);
        orgMilestones.set(created.id, []);
        sendJson(response, 201, { project: created });
        return;
      }
      const projectId = decodeURIComponent(parts[2] ?? "");
      const project = projects.find((p) => p.id === projectId);
      if (!project) { sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Not found" } }); return; }
      if (parts.length === 3 && request.method === "GET") {
        sendJson(response, 200, { project });
        return;
      }
      if (parts.length === 3 && request.method === "PATCH") {
        const body = await readJson(request);
        if (typeof body.name === "string") project.name = body.name.trim();
        if (Object.hasOwn(body, "description")) project.description = body.description;
        if (typeof body.archived === "boolean") {
          project.status = body.archived ? "archived" : "active";
          project.archivedAt = body.archived ? now : null;
        }
        project.updatedAt = now;
        sendJson(response, 200, { project });
        return;
      }
      if (parts[3] === "milestones") {
        const list = orgMilestones.get(projectId) ?? [];
        if (request.method === "GET") { sendJson(response, 200, { milestones: list }); return; }
        if (request.method === "POST") {
          const body = await readJson(request);
          const created = {
            id: `ms-${randomBytes(4).toString("hex")}`, organizationId: orgId, projectId,
            name: String(body.name ?? "").trim(), description: body.description ?? null,
            dueDate: body.dueDate ?? null, position: list.length, status: "active",
            createdBy: user.id, createdAt: now, updatedAt: now, archivedAt: null
          };
          list.push(created);
          orgMilestones.set(projectId, list);
          sendJson(response, 201, { milestone: created });
          return;
        }
      }
      if (parts[3] === "tasks") {
        const tasks = projectTasks.get(projectId) ?? [];
        if (request.method === "GET") { sendJson(response, 200, { tasks }); return; }
        if (request.method === "POST") {
          const body = await readJson(request);
          const created = {
            id: `task-${randomBytes(4).toString("hex")}`, organizationId: orgId, projectId,
            milestoneId: body.milestoneId ?? null, parentTaskId: body.parentTaskId ?? null,
            title: String(body.title ?? "").trim(), description: body.description ?? null,
            status: body.status ?? "todo", priority: body.priority ?? "normal",
            assigneeUserId: body.assigneeUserId ?? null, dueDate: body.dueDate ?? null,
            version: 1, createdBy: user.id, createdAt: now, updatedAt: now, archivedAt: null
          };
          tasks.push(created);
          projectTasks.set(projectId, tasks);
          sendJson(response, 201, { task: created });
          return;
        }
      }
    }

    if (resource === "tasks" && parts[2]) {
      const taskId = decodeURIComponent(parts[2]);
      let foundTask = null;
      for (const tasks of projectTasks.values()) {
        const match = tasks.find((t) => t.id === taskId);
        if (match) { foundTask = match; break; }
      }
      if (!foundTask) { sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Not found" } }); return; }
      if (parts.length === 3 && request.method === "GET") { sendJson(response, 200, { task: foundTask }); return; }
      if (parts.length === 3 && request.method === "PATCH") {
        const body = await readJson(request);
        Object.assign(foundTask, { ...body, version: foundTask.version + 1, updatedAt: now });
        delete foundTask.expectedVersion;
        sendJson(response, 200, { task: foundTask });
        return;
      }
      if (parts[3] === "comments") {
        const list = taskComments.get(taskId) ?? [];
        if (request.method === "GET") { sendJson(response, 200, { comments: list, nextCursor: null }); return; }
        if (request.method === "POST") {
          const body = await readJson(request);
          const created = { id: `cmt-${randomBytes(4).toString("hex")}`, taskId, authorUserId: user.id, body: String(body.body ?? "").trim(), createdAt: now };
          list.unshift(created);
          taskComments.set(taskId, list);
          sendJson(response, 201, { comment: created });
          return;
        }
      }
      if (parts[3] === "activity" && request.method === "GET") {
        sendJson(response, 200, { activity: [{ id: `act-${taskId}`, taskId, actorUserId: user.id, eventType: "task.created", taskVersion: 1, data: {}, createdAt: now }], nextCursor: null });
        return;
      }
    }

    if (resource === "members" && request.method === "GET") {
      sendJson(response, 200, {
        members: [
          { id: "user-owner", fullName: "Avery Owner", role: "owner", joinedAt: "2026-01-01T00:00:00.000Z" },
          { id: "user-manager", fullName: "Morgan Manager", role: "manager", joinedAt: "2026-01-01T00:00:00.000Z" },
          { id: "user-member", fullName: "Mina Member", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" }
        ],
        nextOffset: null
      });
      return;
    }

    if (resource === "teams") {
      const teams = orgTeams.get(orgId);
      if (parts.length === 2 && request.method === "GET") { sendJson(response, 200, { teams, nextOffset: null }); return; }
      if (parts.length === 2 && request.method === "POST") {
        const body = await readJson(request);
        const created = { id: `team-${randomBytes(4).toString("hex")}`, organizationId: orgId, name: String(body.name ?? "").trim(), description: body.description ?? null, createdByUserId: user.id, createdAt: now, updatedAt: now, members: [] };
        teams.push(created);
        sendJson(response, 201, { team: created });
        return;
      }
      const team = teams.find((t) => t.id === decodeURIComponent(parts[2] ?? ""));
      if (!team) { sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Not found" } }); return; }
      if (parts[3] === "members" && request.method === "GET") { sendJson(response, 200, { members: team.members ?? [], nextOffset: null }); return; }
    }

    if (resource === "invitations") {
      const invitations = orgInvitations.get(orgId);
      if (parts.length === 2 && request.method === "GET") { sendJson(response, 200, { invitations, nextOffset: null }); return; }
      if (parts.length === 2 && request.method === "POST") {
        const body = await readJson(request);
        const created = {
          id: `inv-${randomBytes(4).toString("hex")}`, organizationId: orgId,
          email: String(body.email ?? "").trim().toLowerCase(), role: body.role ?? "member",
          invitedByUserId: user.id, status: "pending", createdAt: now, expiresAt: "2026-12-31T00:00:00.000Z",
          acceptedAt: null, acceptedByUserId: null, revokedAt: null, revokedByUserId: null
        };
        invitations.push(created);
        sendJson(response, 201, { invitation: created, acceptanceToken: randomBytes(32).toString("base64url") });
        return;
      }
    }

    if (resource === "analytics") {
      sendJson(response, 503, { error: { code: "ANALYTICS_UNAVAILABLE", message: "Analytics reporting is temporarily unavailable." } });
      return;
    }
  }

  sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
});

server.listen(port, "127.0.0.1");
