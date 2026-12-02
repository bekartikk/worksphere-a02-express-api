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

  sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
});

server.listen(port, "127.0.0.1");
