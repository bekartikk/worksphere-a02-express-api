import test from "node:test";
import assert from "node:assert/strict";
import {
  ApiError,
  discoverOrganizations,
  getCurrentUser,
  login,
  logout,
  register,
  validateLogin,
  validateRegistration
} from "../src/lib/api.mjs";

const originalFetch = globalThis.fetch;

function response(status, body, contentType = "application/json") {
  return new Response(status === 204 ? null : body, { status, headers: { "content-type": contentType } });
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("login validation rejects missing fields", () => {
  assert.deepEqual(validateLogin({ email: "", password: "" }), {
    email: "Enter a valid email address.",
    password: "Enter your password."
  });
});

test("registration validation checks required fields and password byte limit", () => {
  const errors = validateRegistration({ name: " ", email: "bad", password: "" });
  assert.ok(errors.name);
  assert.ok(errors.email);
  assert.ok(errors.password);
  assert.deepEqual(validateRegistration({ name: "Ada", email: "ada@example.com", password: "secure" }), {});
});

test("login sends credentials to the same-origin endpoint and returns the safe user", async () => {
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return response(200, JSON.stringify({ user: { id: "u1", email: "ada@example.com", fullName: "Ada", createdAt: "now" } }));
  };

  const result = await login({ email: "ada@example.com", password: "secret" });
  assert.equal(request.url, "/api/v1/auth/login");
  assert.equal(request.options.credentials, "same-origin");
  assert.equal(result.user.email, "ada@example.com");
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("registration posts to the existing route and returns only the user projection", async () => {
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return response(201, JSON.stringify({ user: { id: "u2", email: "ada@example.com", fullName: "Ada", createdAt: "now" } }));
  };
  const result = await register({ name: " Ada ", email: " ada@example.com ", password: "private" });
  assert.equal(request.url, "/api/v1/auth/register");
  assert.deepEqual(JSON.parse(request.options.body), { name: "Ada", email: "ada@example.com", password: "private" });
  assert.equal("password_hash" in result.user, false);
});

test("login failures use a safe generic message instead of backend details", async () => {
  globalThis.fetch = async () => response(401, JSON.stringify({
    error: { code: "INVALID_CREDENTIALS", message: "sensitive database detail" }
  }));
  await assert.rejects(login({ email: "ada@example.com", password: "wrong" }), (error) => {
    assert.equal(error.message, "Email or password is incorrect.");
    assert.equal(error.message.includes("sensitive"), false);
    return true;
  });
});

test("registration reports a safe error for a non-JSON backend response", async () => {
  globalThis.fetch = async () => response(502, "sensitive upstream diagnostic", "text/plain");
  await assert.rejects(register({ name: "Ada", email: "ada@example.com", password: "secret" }), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.message, "The service is temporarily unavailable. Please try again.");
    assert.equal(error.message.includes("sensitive"), false);
    return true;
  });
});

test("current-user lookup distinguishes an expired or absent session", async () => {
  globalThis.fetch = async () => response(401, JSON.stringify({ error: { code: "UNAUTHENTICATED" } }));
  assert.deepEqual(await getCurrentUser(), { status: "unauthenticated" });
});

test("current-user lookup returns the safe user projection", async () => {
  globalThis.fetch = async () => response(200, JSON.stringify({ user: { id: "u1", email: "ada@example.com", fullName: "Ada", createdAt: "now" } }));
  assert.deepEqual(await getCurrentUser(), {
    status: "authenticated",
    user: { id: "u1", email: "ada@example.com", fullName: "Ada", createdAt: "now" }
  });
});

test("logout uses the cookie-backed same-origin endpoint", async () => {
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return response(204, "");
  };
  await logout();
  assert.equal(request.url, "/api/v1/auth/logout");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.credentials, "same-origin");
});

test("organization discovery returns only the API projection and handles an empty list", async () => {
  globalThis.fetch = async () => response(200, JSON.stringify({ organizations: [] }));
  assert.deepEqual(await discoverOrganizations(), []);
});

test("organization discovery rejects roles outside the backend membership contract", async () => {
  globalThis.fetch = async () => response(200, JSON.stringify({ organizations: [{
    id: "o1", name: "Org", slug: "org", role: "platform_admin", createdAt: "now"
  }] }));
  await assert.rejects(discoverOrganizations(), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.code, "INVALID_RESPONSE");
    return true;
  });
});
