import test from "node:test";
import assert from "node:assert/strict";
import {
  ApiError,
  downloadAttachment,
  discoverOrganizations,
  getCurrentUser,
  login,
  logout,
  register,
  refreshSession,
  restoreCurrentUser,
  uploadAttachment,
  validateAttachmentFile,
  validateLogin,
  validateRegistration
} from "../src/lib/api.mjs";

const originalFetch = globalThis.fetch;
const attachmentRecord = {
  id: "attachment-1",
  organizationId: "org-1",
  projectId: "project-1",
  taskId: null,
  uploadedByUserId: "user-1",
  filename: "report.pdf",
  mediaType: "application/pdf",
  byteSize: 8,
  state: "available",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  scanCompletedAt: "2026-12-01T00:00:00.000Z",
  storageDeletedAt: null
};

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

test("session restoration rotates an HttpOnly-cookie refresh token after the access session expires", async () => {
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url === "/api/v1/auth/me") {
      return response(401, JSON.stringify({ error: { code: "UNAUTHENTICATED" } }));
    }
    return response(200, JSON.stringify({ user: { id: "u1", email: "ada@example.com", fullName: "Ada", createdAt: "now" } }));
  };

  assert.deepEqual(await restoreCurrentUser(), {
    status: "authenticated",
    user: { id: "u1", email: "ada@example.com", fullName: "Ada", createdAt: "now" }
  });
  assert.deepEqual(requests.map(({ url }) => url), ["/api/v1/auth/me", "/api/v1/auth/refresh"]);
  assert.equal(requests[1].options.method, "POST");
  assert.equal(requests[1].options.credentials, "same-origin");
  assert.equal(requests[1].options.body, undefined);
  assert.deepEqual(requests[1].options.headers, { Accept: "application/json" });
});

test("session restoration stays unauthenticated when refresh is disabled or invalid", async () => {
  globalThis.fetch = async (url) => url.endsWith("/me")
    ? response(401, JSON.stringify({ error: { code: "UNAUTHENTICATED" } }))
    : response(404, JSON.stringify({ error: { code: "NOT_FOUND" } }));
  assert.deepEqual(await restoreCurrentUser(), { status: "unauthenticated" });
});

test("refresh endpoint returns only the validated user projection", async () => {
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return response(200, JSON.stringify({ user: { id: "u1", email: "ada@example.com", fullName: "Ada", createdAt: "now", passwordHash: "no" } }));
  };
  assert.deepEqual(await refreshSession(), {
    user: { id: "u1", email: "ada@example.com", fullName: "Ada", createdAt: "now" }
  });
  assert.equal(request.url, "/api/v1/auth/refresh");
  assert.equal(request.options.credentials, "same-origin");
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

test("attachment upload uses the tenant-scoped raw-stream contract with safe headers", async () => {
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return response(201, JSON.stringify({ attachment: attachmentRecord, replayed: false }));
  };
  const file = new Blob(["%PDF-1.7"], { type: "application/pdf" });

  const result = await uploadAttachment("org-1", { projectId: "project-1" }, file, "report.pdf", "request-key-1");

  assert.equal(request.url, "/api/v1/organizations/org-1/projects/project-1/attachments");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.credentials, "same-origin");
  assert.equal(request.options.headers["Content-Type"], "application/octet-stream");
  assert.equal(request.options.headers["X-Attachment-Filename"], "report.pdf");
  assert.equal(request.options.headers["Idempotency-Key"], "request-key-1");
  assert.equal(request.options.body, file);
  assert.deepEqual(result, { attachment: attachmentRecord, replayed: false });
});

test("attachment upload maps a scanner-unavailable response without exposing backend details", async () => {
  globalThis.fetch = async () => response(503, JSON.stringify({
    error: { code: "SCANNER_UNAVAILABLE", message: "internal scanner host and key" }
  }));

  await assert.rejects(
    uploadAttachment("org-1", { taskId: "task-1" }, new Blob(["%PDF-1.7"]), "report.pdf", "request-key-2"),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, "SCANNER_UNAVAILABLE");
      assert.equal(error.message, "File scanning is unavailable. Uploads are temporarily disabled.");
      assert.equal(error.message.includes("host"), false);
      return true;
    }
  );
});

test("attachment download uses the organization-scoped same-origin route", async () => {
  let request;
  const file = new Blob(["private file"]);
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response(file, { status: 200, headers: { "content-type": "application/pdf" } });
  };

  const result = await downloadAttachment("org-1", "attachment-1");

  assert.equal(request.url, "/api/v1/organizations/org-1/attachments/attachment-1/content");
  assert.equal(request.options.credentials, "same-origin");
  assert.equal(request.options.cache, "no-store");
  assert.equal(await result.blob.text(), "private file");
});

test("attachment file validation checks extensions, filename safety and the 25 MB limit", () => {
  assert.equal(validateAttachmentFile({ name: "report.PDF", size: 1 }), null);
  assert.equal(validateAttachmentFile({ name: "photo.webp", size: 1 }), null);
  assert.match(validateAttachmentFile({ name: "image.svg", size: 1 }), /file type is not supported/u);
  assert.match(validateAttachmentFile({ name: "../report.pdf", size: 1 }), /filename is not supported/u);
  assert.match(validateAttachmentFile({ name: "report.pdf", size: 0 }), /non-empty/u);
  assert.match(validateAttachmentFile({ name: "report.pdf", size: 25 * 1024 * 1024 + 1 }), /25 MB/u);
  assert.match(validateAttachmentFile({ name: "说明.pdf", size: 1 }), /cannot safely send that filename/u);
});

test("createOrganization posts validated payload and rejects invalid slugs client-side", async () => {
  const { createOrganization, ApiError } = await import("../src/lib/api.mjs");
  await assert.rejects(
    () => createOrganization({ name: "Acme", slug: "Invalid Slug!" }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "INVALID_REQUEST"
  );

  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, method: init.method, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      organization: {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Acme Corp",
        slug: "acme-corp",
        role: "owner",
        createdAt: "2026-12-01T00:00:00.000Z"
      }
    }), { status: 201, headers: { "content-type": "application/json" } });
  };
  try {
    const org = await createOrganization({ name: "  Acme Corp ", slug: "Acme-Corp" });
    assert.equal(captured.url, "/api/v1/organizations");
    assert.equal(captured.method, "POST");
    assert.deepEqual(captured.body, { name: "Acme Corp", slug: "acme-corp" });
    assert.equal(org.role, "owner");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("updateOrganizationMemberRole and removeOrganizationMember call tenant-scoped member endpoints", async () => {
  const { updateOrganizationMemberRole, removeOrganizationMember, ApiError } = await import("../src/lib/api.mjs");
  const orgId = "11111111-1111-4111-8111-111111111111";
  const userId = "22222222-2222-4222-8222-222222222222";

  await assert.rejects(
    () => updateOrganizationMemberRole(orgId, userId, "superadmin"),
    (err) => err instanceof ApiError && err.status === 400 && err.code === "INVALID_REQUEST"
  );

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === "PATCH") {
      return new Response(JSON.stringify({
        member: { id: userId, role: "manager", joinedAt: "2026-12-01T00:00:00.000Z" }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(null, { status: 204 });
  };
  try {
    const updated = await updateOrganizationMemberRole(orgId, userId, "manager");
    assert.equal(updated.role, "manager");
    await removeOrganizationMember(orgId, userId);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, `/api/v1/organizations/${orgId}/members/${userId}`);
    assert.equal(calls[0].method, "PATCH");
    assert.deepEqual(calls[0].body, { role: "manager" });
    assert.equal(calls[1].url, `/api/v1/organizations/${orgId}/members/${userId}`);
    assert.equal(calls[1].method, "DELETE");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
