const API_BASE = "/api/v1";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const ORGANIZATION_ROLES = new Set(["owner", "admin", "manager", "member"]);

const SAFE_MESSAGES = Object.freeze({
  INVALID_CREDENTIALS: "Email or password is incorrect.",
  REGISTRATION_UNAVAILABLE: "Unable to register with these details.",
  VALIDATION_ERROR: "Check the information and try again.",
  AUTHENTICATION_UNAVAILABLE: "The service is temporarily unavailable. Please try again.",
  UNAUTHENTICATED: "Please sign in to continue.",
  TOO_MANY_REQUESTS: "Too many attempts. Please wait and try again."
});

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function validateUser(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string" ||
      typeof value.email !== "string" || typeof value.fullName !== "string" ||
      typeof value.createdAt !== "string") {
    throw new ApiError(502, "INVALID_RESPONSE", "The service returned an unexpected response.");
  }
  return { id: value.id, email: value.email, fullName: value.fullName, createdAt: value.createdAt };
}

async function readJson(response) {
  const contentType = response.headers.get("content-type") ?? "";
  if (!/^(application\/json|application\/[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(contentType)) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function request(path, { method = "GET", body } = {}) {
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? { Accept: "application/json" } : {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store"
    });
  } catch {
    throw new ApiError(0, "NETWORK_UNAVAILABLE", "Unable to reach WorkSphere. Check your connection and try again.");
  }

  const payload = response.status === 204 ? null : await readJson(response);
  if (!response.ok) {
    const code = typeof payload?.error?.code === "string" ? payload.error.code : "REQUEST_FAILED";
    const message = SAFE_MESSAGES[code] ?? (response.status >= 500
      ? "The service is temporarily unavailable. Please try again."
      : "The request could not be completed.");
    throw new ApiError(response.status, code, message);
  }
  if (response.status !== 204 && payload === null) {
    throw new ApiError(502, "INVALID_RESPONSE", "The service returned an unexpected response.");
  }
  return payload;
}

export function validateLogin(values) {
  const errors = {};
  if (typeof values.email !== "string" || !EMAIL_PATTERN.test(values.email.trim()) || values.email.length > 320) {
    errors.email = "Enter a valid email address.";
  }
  if (typeof values.password !== "string" || values.password.length === 0) {
    errors.password = "Enter your password.";
  }
  return errors;
}

export function validateRegistration(values) {
  const errors = {};
  const name = typeof values.name === "string" ? values.name.trim() : "";
  if (!name || name.length > 160) errors.name = "Enter your name (up to 160 characters).";
  if (typeof values.email !== "string" || !EMAIL_PATTERN.test(values.email.trim()) || values.email.length > 320) {
    errors.email = "Enter a valid email address.";
  }
  if (typeof values.password !== "string" || values.password.length === 0 ||
      new TextEncoder().encode(values.password).length > 1024) {
    errors.password = "Enter a password of up to 1024 UTF-8 bytes.";
  }
  return errors;
}

export async function register(values) {
  const payload = await request("/auth/register", {
    method: "POST",
    body: { name: values.name.trim(), email: values.email.trim(), password: values.password }
  });
  return { user: validateUser(payload?.user) };
}

export async function login(values) {
  const payload = await request("/auth/login", {
    method: "POST",
    body: { email: values.email.trim(), password: values.password }
  });
  return { user: validateUser(payload?.user) };
}

export async function logout() {
  await request("/auth/logout", { method: "POST" });
}

export async function getCurrentUser() {
  try {
    const payload = await request("/auth/me");
    return { status: "authenticated", user: validateUser(payload?.user) };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return { status: "unauthenticated" };
    throw error;
  }
}

export async function discoverOrganizations() {
  const payload = await request("/organizations");
  if (!Array.isArray(payload?.organizations)) {
    throw new ApiError(502, "INVALID_RESPONSE", "The service returned an unexpected response.");
  }
  return payload.organizations.map((organization) => {
    if (!organization || typeof organization.id !== "string" || typeof organization.name !== "string" ||
        typeof organization.slug !== "string" || !ORGANIZATION_ROLES.has(organization.role) ||
        typeof organization.createdAt !== "string") {
      throw new ApiError(502, "INVALID_RESPONSE", "The service returned an unexpected response.");
    }
    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      role: organization.role,
      createdAt: organization.createdAt
    };
  });
}
