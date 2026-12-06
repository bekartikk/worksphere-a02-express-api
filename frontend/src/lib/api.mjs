const API_BASE = "/api/v1";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const ORGANIZATION_ROLES = new Set(["owner", "admin", "manager", "member"]);

const SAFE_MESSAGES = Object.freeze({
  INVALID_CREDENTIALS: "Email or password is incorrect.",
  REGISTRATION_UNAVAILABLE: "Unable to register with these details.",
  VALIDATION_ERROR: "Check the information and try again.",
  INVALID_REQUEST: "Check the submitted fields and try again.",
  AUTHENTICATION_UNAVAILABLE: "The service is temporarily unavailable. Please try again.",
  UNAUTHENTICATED: "Please sign in to continue.",
  FORBIDDEN: "You do not have permission to perform this action.",
  ANALYTICS_FORBIDDEN: "You do not have permission to view analytics reports.",
  NOT_FOUND: "The requested resource was not found or is outside this organization.",
  CONFLICT: "This action conflicts with an existing record. Refresh and try again.",
  TASK_VERSION_CONFLICT: "This task changed since you opened it. Reload and try again.",
  ANALYTICS_UNAVAILABLE: "Analytics reporting is temporarily unavailable.",
  TOO_MANY_REQUESTS: "Too many attempts. Please wait and try again.",
  ATTACHMENT_TOO_LARGE: "This file is larger than the 25 MB upload limit.",
  UNSUPPORTED_MEDIA_TYPE: "This file type is not supported. Choose a PDF, PNG, JPEG, or WebP file.",
  ATTACHMENT_REJECTED: "This file did not pass the security scan and was not made available.",
  SCANNER_UNAVAILABLE: "File scanning is unavailable. Uploads are temporarily disabled.",
  ATTACHMENT_STORAGE_UNAVAILABLE: "Attachment storage is temporarily unavailable.",
  ATTACHMENT_CONTENT_UNAVAILABLE: "This attachment cannot be downloaded right now. Please try again later.",
  ATTACHMENT_CONFLICT: "This attachment action conflicts with its current state. Refresh and try again.",
  ATTACHMENT_QUOTA_EXCEEDED: "This organization has reached its attachment storage limit.",
  RATE_LIMIT_UNAVAILABLE: "Uploads are temporarily unavailable. Please try again later.",
  SERVICE_UNAVAILABLE: "Attachment service is temporarily unavailable. Please try again later."
});

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (typeof extra.currentVersion === "number") {
      this.currentVersion = extra.currentVersion;
    }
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

function errorFromResponse(response, payload) {
  const code = typeof payload?.error?.code === "string" ? payload.error.code : "REQUEST_FAILED";
  const message = SAFE_MESSAGES[code] ?? (response.status >= 500
    ? "The service is temporarily unavailable. Please try again."
    : "The request could not be completed.");
  return new ApiError(response.status, code, message, {
    currentVersion: payload?.error?.currentVersion
  });
}

function validateAttachment(value) {
  const states = new Set(["pending", "available", "failed", "rejected", "deleted"]);
  const mediaTypes = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp"]);
  if (!value || typeof value !== "object" || typeof value.id !== "string" ||
      typeof value.organizationId !== "string" || typeof value.projectId !== "string" ||
      !(value.taskId === null || typeof value.taskId === "string") ||
      typeof value.uploadedByUserId !== "string" || typeof value.filename !== "string" ||
      !(value.mediaType === null || mediaTypes.has(value.mediaType)) ||
      !(value.byteSize === null || (Number.isSafeInteger(value.byteSize) && value.byteSize >= 1)) ||
      !states.has(value.state) || typeof value.createdAt !== "string" ||
      typeof value.updatedAt !== "string" ||
      !(value.scanCompletedAt === null || typeof value.scanCompletedAt === "string") ||
      !(value.storageDeletedAt === null || typeof value.storageDeletedAt === "string")) {
    throw new ApiError(502, "INVALID_RESPONSE", "The service returned an unexpected attachment response.");
  }
  return {
    id: value.id,
    organizationId: value.organizationId,
    projectId: value.projectId,
    taskId: value.taskId,
    uploadedByUserId: value.uploadedByUserId,
    filename: value.filename,
    mediaType: value.mediaType,
    byteSize: value.byteSize,
    state: value.state,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    scanCompletedAt: value.scanCompletedAt,
    storageDeletedAt: value.storageDeletedAt
  };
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
    throw errorFromResponse(response, payload);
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

export async function refreshSession() {
  const payload = await request("/auth/refresh", { method: "POST" });
  return { user: validateUser(payload?.user) };
}

export async function restoreCurrentUser() {
  const current = await getCurrentUser();
  if (current.status === "authenticated") return current;

  try {
    const refreshed = await refreshSession();
    return { status: "authenticated", user: refreshed.user };
  } catch (error) {
    // Refresh is optional and may be disabled by server configuration.
    if (error instanceof ApiError && (error.status === 401 || error.status === 404)) return current;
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

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export async function createOrganization(input) {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  const slug = typeof input?.slug === "string" ? input.slug.trim().toLowerCase() : "";
  if (!name || name.length > 160 || !slug || slug.length > 80 || !SLUG_PATTERN.test(slug)) {
    throw new ApiError(400, "INVALID_REQUEST", SAFE_MESSAGES.INVALID_REQUEST);
  }
  const payload = await request("/organizations", {
    method: "POST",
    body: { name, slug }
  });
  const organization = payload?.organization;
  if (!organization || typeof organization.id !== "string" || typeof organization.name !== "string" ||
      typeof organization.slug !== "string" || !ORGANIZATION_ROLES.has(organization.role) ||
      typeof organization.createdAt !== "string") {
    throw new ApiError(502, "INVALID_RESPONSE", "The service returned an unexpected organization response.");
  }
  return {
    id: organization.id,
    name: organization.name,
    slug: organization.slug,
    role: organization.role,
    createdAt: organization.createdAt
  };
}

function orgPath(organizationId, suffix) {
  return `/organizations/${encodeURIComponent(organizationId)}${suffix}`;
}

function buildQuery(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export async function listProjects(organizationId, { limit = 100 } = {}) {
  const payload = await request(orgPath(organizationId, `/projects${buildQuery({ limit })}`));
  if (!Array.isArray(payload?.projects)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected projects response.");
  return payload.projects;
}

export async function getProject(organizationId, projectId) {
  const payload = await request(orgPath(organizationId, `/projects/${encodeURIComponent(projectId)}`));
  if (!payload?.project) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected project response.");
  return payload.project;
}

export async function createProject(organizationId, input) {
  const payload = await request(orgPath(organizationId, "/projects"), {
    method: "POST",
    body: input
  });
  if (!payload?.project) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected project response.");
  return payload.project;
}

export async function updateProject(organizationId, projectId, input) {
  const payload = await request(orgPath(organizationId, `/projects/${encodeURIComponent(projectId)}`), {
    method: "PATCH",
    body: input
  });
  if (!payload?.project) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected project response.");
  return payload.project;
}

export async function listMilestones(organizationId, projectId, { limit = 100 } = {}) {
  const payload = await request(orgPath(organizationId, `/projects/${encodeURIComponent(projectId)}/milestones${buildQuery({ limit })}`));
  if (!Array.isArray(payload?.milestones)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected milestones response.");
  return payload.milestones;
}

export async function createMilestone(organizationId, projectId, input) {
  const payload = await request(orgPath(organizationId, `/projects/${encodeURIComponent(projectId)}/milestones`), {
    method: "POST",
    body: input
  });
  if (!payload?.milestone) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected milestone response.");
  return payload.milestone;
}

export async function listTasks(organizationId, projectId, { limit = 100 } = {}) {
  const payload = await request(orgPath(organizationId, `/projects/${encodeURIComponent(projectId)}/tasks${buildQuery({ limit })}`));
  if (!Array.isArray(payload?.tasks)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected tasks response.");
  return payload.tasks;
}

export async function getTask(organizationId, taskId) {
  const payload = await request(orgPath(organizationId, `/tasks/${encodeURIComponent(taskId)}`));
  if (!payload?.task) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected task response.");
  return payload.task;
}

export async function createTask(organizationId, projectId, input) {
  const payload = await request(orgPath(organizationId, `/projects/${encodeURIComponent(projectId)}/tasks`), {
    method: "POST",
    body: input
  });
  if (!payload?.task) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected task response.");
  return payload.task;
}

export async function updateTask(organizationId, taskId, input) {
  const payload = await request(orgPath(organizationId, `/tasks/${encodeURIComponent(taskId)}`), {
    method: "PATCH",
    body: input
  });
  if (!payload?.task) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected task response.");
  return payload.task;
}

export async function listTaskComments(organizationId, taskId, { limit = 25, cursor } = {}) {
  const payload = await request(orgPath(organizationId, `/tasks/${encodeURIComponent(taskId)}/comments${buildQuery({ limit, cursor })}`));
  if (!Array.isArray(payload?.comments)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected comments response.");
  return { comments: payload.comments, nextCursor: payload.nextCursor ?? null };
}

export async function addTaskComment(organizationId, taskId, body) {
  const payload = await request(orgPath(organizationId, `/tasks/${encodeURIComponent(taskId)}/comments`), {
    method: "POST",
    body: { body }
  });
  if (!payload?.comment) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected comment response.");
  return payload.comment;
}

export async function listTaskActivity(organizationId, taskId, { limit = 25, cursor } = {}) {
  const payload = await request(orgPath(organizationId, `/tasks/${encodeURIComponent(taskId)}/activity${buildQuery({ limit, cursor })}`));
  if (!Array.isArray(payload?.activity)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected activity response.");
  return { activity: payload.activity, nextCursor: payload.nextCursor ?? null };
}

export async function listOrganizationMembers(organizationId, { limit = 50, offset = 0 } = {}) {
  const payload = await request(orgPath(organizationId, `/members${buildQuery({ limit, offset })}`));
  if (!Array.isArray(payload?.members)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected members response.");
  return { members: payload.members, nextOffset: payload.nextOffset ?? null };
}

export async function updateOrganizationMemberRole(organizationId, userId, role) {
  if (!ORGANIZATION_ROLES.has(role)) {
    throw new ApiError(400, "INVALID_REQUEST", SAFE_MESSAGES.INVALID_REQUEST);
  }
  const payload = await request(orgPath(organizationId, `/members/${encodeURIComponent(userId)}`), {
    method: "PATCH",
    body: { role }
  });
  const member = payload?.member;
  if (!member || typeof member.id !== "string" || !ORGANIZATION_ROLES.has(member.role) ||
      typeof member.joinedAt !== "string") {
    throw new ApiError(502, "INVALID_RESPONSE", "Unexpected member update response.");
  }
  return member;
}

export async function removeOrganizationMember(organizationId, userId) {
  await request(orgPath(organizationId, `/members/${encodeURIComponent(userId)}`), {
    method: "DELETE"
  });
}

export async function listTeams(organizationId, { limit = 50, offset = 0 } = {}) {
  const payload = await request(orgPath(organizationId, `/teams${buildQuery({ limit, offset })}`));
  if (!Array.isArray(payload?.teams)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected teams response.");
  return { teams: payload.teams, nextOffset: payload.nextOffset ?? null };
}

export async function createTeam(organizationId, input) {
  const payload = await request(orgPath(organizationId, "/teams"), {
    method: "POST",
    body: input
  });
  if (!payload?.team) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected team response.");
  return payload.team;
}

export async function updateTeam(organizationId, teamId, input) {
  const payload = await request(orgPath(organizationId, `/teams/${encodeURIComponent(teamId)}`), {
    method: "PATCH",
    body: input
  });
  if (!payload?.team) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected team response.");
  return payload.team;
}

export async function listTeamMembers(organizationId, teamId, { limit = 50, offset = 0 } = {}) {
  const payload = await request(orgPath(organizationId, `/teams/${encodeURIComponent(teamId)}/members${buildQuery({ limit, offset })}`));
  if (!Array.isArray(payload?.members)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected team members response.");
  return { members: payload.members, nextOffset: payload.nextOffset ?? null };
}

export async function addTeamMember(organizationId, teamId, input) {
  const payload = await request(orgPath(organizationId, `/teams/${encodeURIComponent(teamId)}/members`), {
    method: "POST",
    body: input
  });
  if (!payload?.member) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected team member response.");
  return payload.member;
}

export async function updateTeamMemberRole(organizationId, teamId, userId, role) {
  const payload = await request(orgPath(organizationId, `/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`), {
    method: "PATCH",
    body: { role }
  });
  if (!payload?.member) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected team member response.");
  return payload.member;
}

export async function removeTeamMember(organizationId, teamId, userId) {
  await request(orgPath(organizationId, `/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`), {
    method: "DELETE"
  });
}

export async function listInvitations(organizationId, { limit = 50, offset = 0, status } = {}) {
  const payload = await request(orgPath(organizationId, `/invitations${buildQuery({ limit, offset, status })}`));
  if (!Array.isArray(payload?.invitations)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected invitations response.");
  return { invitations: payload.invitations, nextOffset: payload.nextOffset ?? null };
}

export async function createInvitation(organizationId, input) {
  const payload = await request(orgPath(organizationId, "/invitations"), {
    method: "POST",
    body: input
  });
  if (!payload?.invitation || typeof payload?.acceptanceToken !== "string") {
    throw new ApiError(502, "INVALID_RESPONSE", "Unexpected invitation response.");
  }
  return { invitation: payload.invitation, acceptanceToken: payload.acceptanceToken };
}

export async function revokeInvitation(organizationId, invitationId) {
  const payload = await request(orgPath(organizationId, `/invitations/${encodeURIComponent(invitationId)}/revoke`), {
    method: "POST"
  });
  if (!payload?.invitation) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected invitation response.");
  return payload.invitation;
}

export async function acceptInvitation(token) {
  const payload = await request("/invitations/accept", {
    method: "POST",
    body: { token }
  });
  if (!payload?.membership) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected invitation acceptance response.");
  return payload.membership;
}

export async function getAnalyticsOverview(organizationId, query = {}) {
  return request(orgPath(organizationId, `/analytics/overview${buildQuery(query)}`));
}

export function validateAttachmentFile(file) {
  const maxBytes = 25 * 1024 * 1024;
  const allowedExtensions = new Set(["pdf", "png", "jpg", "jpeg", "webp"]);
  if (!file || typeof file.name !== "string" || !Number.isSafeInteger(file.size)) {
    return "Choose a file to upload.";
  }
  const filename = file.name.trim();
  if (!filename || filename.length > 255 || /[\u0000-\u001f\u007f-\u009f/\\]/u.test(filename) || filename === "." || filename === "..") {
    return "The filename is not supported. Rename the file and try again.";
  }
  if ([...filename].some((character) => character.codePointAt(0) > 0xff)) {
    return "This upload endpoint cannot safely send that filename. Rename it using basic Latin characters and try again.";
  }
  if (file.size < 1) return "Choose a non-empty file.";
  if (file.size > maxBytes) return "This file is larger than the 25 MB upload limit.";
  const extension = filename.includes(".") ? filename.split(".").pop()?.toLowerCase() : "";
  if (!extension || !allowedExtensions.has(extension)) {
    return "This file type is not supported. Choose a PDF, PNG, JPEG, or WebP file.";
  }
  return null;
}

export async function listProjectAttachments(organizationId, projectId, { limit = 25, offset = 0 } = {}) {
  const payload = await request(orgPath(organizationId, `/projects/${encodeURIComponent(projectId)}/attachments${buildQuery({ limit, offset })}`));
  if (!Array.isArray(payload?.attachments)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected attachments response.");
  return { attachments: payload.attachments.map(validateAttachment), nextOffset: payload.nextOffset ?? null };
}

export async function listTaskAttachments(organizationId, taskId, { limit = 25, offset = 0 } = {}) {
  const payload = await request(orgPath(organizationId, `/tasks/${encodeURIComponent(taskId)}/attachments${buildQuery({ limit, offset })}`));
  if (!Array.isArray(payload?.attachments)) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected attachments response.");
  return { attachments: payload.attachments.map(validateAttachment), nextOffset: payload.nextOffset ?? null };
}

export async function getAttachmentMetadata(organizationId, attachmentId) {
  const payload = await request(orgPath(organizationId, `/attachments/${encodeURIComponent(attachmentId)}`));
  if (!payload?.attachment) throw new ApiError(502, "INVALID_RESPONSE", "Unexpected attachment metadata response.");
  return validateAttachment(payload.attachment);
}

export async function uploadAttachment(organizationId, target, file, filename, idempotencyKey) {
  const projectId = target?.projectId;
  const taskId = target?.taskId;
  if ((typeof projectId === "string") === (typeof taskId === "string") ||
      !file || typeof filename !== "string" || !filename.trim() || filename.length > 255 ||
      /[\u0000-\u001f\u007f-\u009f/\\]/u.test(filename) ||
      typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
    throw new ApiError(400, "INVALID_REQUEST", SAFE_MESSAGES.INVALID_REQUEST);
  }
  const suffix = projectId
    ? `/projects/${encodeURIComponent(projectId)}/attachments`
    : `/tasks/${encodeURIComponent(taskId)}/attachments`;
  let response;
  try {
    response = await fetch(`${API_BASE}${orgPath(organizationId, suffix)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Attachment-Filename": filename.trim(),
        "Idempotency-Key": idempotencyKey
      },
      body: file,
      cache: "no-store"
    });
  } catch {
    throw new ApiError(0, "NETWORK_UNAVAILABLE", "Unable to reach WorkSphere. Check your connection and try again.");
  }
  const payload = await readJson(response);
  if (!response.ok) throw errorFromResponse(response, payload);
  if (!payload?.attachment || typeof payload.replayed !== "boolean") {
    throw new ApiError(502, "INVALID_RESPONSE", "The service returned an unexpected upload response.");
  }
  return { attachment: validateAttachment(payload.attachment), replayed: payload.replayed };
}

export async function downloadAttachment(organizationId, attachmentId) {
  let response;
  try {
    response = await fetch(`${API_BASE}${orgPath(organizationId, `/attachments/${encodeURIComponent(attachmentId)}/content`)}`, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/octet-stream" },
      cache: "no-store"
    });
  } catch {
    throw new ApiError(0, "NETWORK_UNAVAILABLE", "Unable to reach WorkSphere. Check your connection and try again.");
  }
  if (!response.ok) throw errorFromResponse(response, await readJson(response));
  return { blob: await response.blob() };
}
