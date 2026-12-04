import test from "node:test";
import assert from "node:assert/strict";
import { getRoleNavigation, getRoleLabel, safeReturnTo } from "../src/lib/workspace.mjs";
import { buildSessionCookieHeader, fetchSessionApi, readOrganizationList, readSafeUser, sessionCookieName } from "../src/lib/server-auth-core.mjs";

test("manager keeps its stored value and displays as Project Manager", () => {
  assert.equal(getRoleLabel("manager"), "Project Manager");
});

test("each organization role receives its own presentation navigation", () => {
  const roles = ["owner", "admin", "manager", "member"];
  const menus = roles.map((role) => getRoleNavigation(role).map((item) => item.label));
  assert.equal(new Set(menus.map((items) => items.join("|"))).size, 4);
  assert.ok(getRoleNavigation("owner").some((item) => item.label === "Members" && item.available && item.href === "/workspace/members"));
  assert.ok(getRoleNavigation("admin").some((item) => item.label === "Invitations" && item.available && item.href === "/workspace/invitations"));
  assert.ok(getRoleNavigation("manager").some((item) => item.label === "Projects" && item.available && item.href === "/workspace/projects"));
  assert.ok(getRoleNavigation("member").some((item) => item.label === "My tasks" && item.available && item.href === "/workspace/tasks"));
  const unavailableLabels = new Set(["Organization settings", "Ownership"]);
  for (const role of roles) {
    for (const item of getRoleNavigation(role)) {
      if (unavailableLabels.has(item.label)) {
        assert.equal(item.available, false);
        assert.equal(item.href, null);
      } else {
        assert.equal(item.available, true);
        assert.ok(typeof item.href === "string" && item.href.startsWith("/workspace"));
      }
    }
  }
});

test("unknown roles do not receive organization navigation", () => {
  assert.equal(getRoleNavigation("platform_admin").length, 0);
});

test("safe server projections accept only known membership roles and omit extra fields", () => {
  assert.deepEqual(readSafeUser({ user: { id: "u1", email: "user@example.test", fullName: "User", createdAt: "now", password_hash: "never expose" } }), {
    id: "u1", email: "user@example.test", fullName: "User", createdAt: "now"
  });
  assert.deepEqual(readOrganizationList({ organizations: [{ id: "o1", name: "Org", slug: "org", role: "manager", createdAt: "now", secret: "ignored" }] }), [
    { id: "o1", name: "Org", slug: "org", role: "manager", createdAt: "now" }
  ]);
  assert.equal(readOrganizationList({ organizations: [{ id: "o1", name: "Org", slug: "org", role: "platform_admin", createdAt: "now" }] }), null);
});

test("return destinations remain same-origin local paths", () => {
  assert.equal(safeReturnTo("/workspace?organizationId=org-1"), "/workspace?organizationId=org-1");
  assert.equal(safeReturnTo("//evil.example/path"), "/workspace");
  assert.equal(safeReturnTo("https://evil.example/path"), "/workspace");
  assert.equal(safeReturnTo("/\\evil.example"), "/workspace");
});

test("server auth forwards only the validated session cookie and treats 401 as unauthenticated", async () => {
  const token = "A".repeat(43);
  assert.equal(buildSessionCookieHeader(token, "development"), `worksphere_session_dev=${token}`);
  assert.equal(buildSessionCookieHeader("invalid", "development"), null);
  let request;
  const result = await fetchSessionApi("/api/v1/auth/me", {
    cookieValue: token,
    nodeEnv: "development",
    apiOrigin: "http://127.0.0.1:4000",
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED" } }), {
        status: 401,
        headers: { "content-type": "application/json" }
      });
    }
  });
  assert.equal(result.status, "unauthenticated");
  assert.equal(request.options.headers.cookie, `worksphere_session_dev=${token}`);
  assert.equal(request.options.cache, "no-store");
  assert.equal(request.options.headers.cookie.includes("other_cookie"), false);
});

test("server auth rejects insecure production API origins before fetching", async () => {
  let requests = 0;
  const result = await fetchSessionApi("/api/v1/auth/me", {
    cookieValue: "A".repeat(43),
    nodeEnv: "production",
    apiOrigin: "http://api.example.test",
    fetchImpl: async () => { requests++; throw new Error("must not fetch"); }
  });
  assert.equal(result.status, "unavailable");
  assert.equal(requests, 0);
});

test("server auth preserves forbidden platform status without treating it as authentication", async () => {
  const result = await fetchSessionApi("/api/v1/platform/me", {
    cookieValue: "A".repeat(43),
    nodeEnv: "production",
    apiOrigin: "https://api.example.test",
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: "FORBIDDEN" } }), {
      status: 403,
      headers: { "content-type": "application/json" }
    })
  });
  assert.deepEqual(result, { status: "forbidden" });
});

test("server auth cookie name follows the backend local and secure environments", () => {
  assert.equal(sessionCookieName("development"), "worksphere_session_dev");
  assert.equal(sessionCookieName("production"), "__Host-worksphere_session");
});
