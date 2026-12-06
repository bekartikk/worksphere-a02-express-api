const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const STATUSES = new Set(["todo", "in_progress", "blocked", "done"]);
const PRIORITIES = new Set(["low", "normal", "high", "urgent"]);

export class InputValidationError extends Error {
  constructor(message = "Request data is invalid.") {
    super(message);
    this.name = "InputValidationError";
    this.code = "INVALID_REQUEST";
  }
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertRecord(value) {
  if (!record(value)) throw new InputValidationError();
}

function assertKeys(value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new InputValidationError();
  }
}

function text(value, { max, optional = false, nullable = false } = {}) {
  if (value === undefined && optional) return null;
  if (value === null && nullable) return null;
  if (typeof value !== "string") throw new InputValidationError();
  const normalized = value.trim();
  if (!normalized || normalized.length > max) throw new InputValidationError();
  return normalized;
}

function dateOnly(value, optional = false) {
  if (value === undefined && optional) return null;
  if (value === null && optional) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new InputValidationError();
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new InputValidationError();
  }
  return value;
}

function uuidOrNull(value, optional = false) {
  if (value === undefined && optional) return null;
  if (value === null && optional) return null;
  if (typeof value !== "string" || !UUID.test(value)) throw new InputValidationError();
  return value.toLowerCase();
}

function enumValue(value, choices, optional = false) {
  if (value === undefined && optional) return null;
  if (typeof value !== "string" || !choices.has(value)) throw new InputValidationError();
  return value;
}

export function parseOrganizationId(value) {
  return uuidOrNull(value);
}

export function parseProjectInput(input) {
  assertRecord(input);
  assertKeys(input, new Set(["name", "description"]));
  return {
    name: text(input.name, { max: 160 }),
    description: text(input.description, { max: 12000, optional: true, nullable: true })
  };
}

export function parseProjectPatch(input) {
  assertRecord(input);
  assertKeys(input, new Set(["name", "description", "archived"]));
  const fields = {};
  if (Object.hasOwn(input, "name")) fields.name = text(input.name, { max: 160 });
  if (Object.hasOwn(input, "description")) fields.description = text(input.description, { max: 12000, nullable: true });
  if (Object.hasOwn(input, "archived")) {
    if (typeof input.archived !== "boolean") throw new InputValidationError();
    fields.archived = input.archived;
  }
  if (!Object.keys(fields).length) throw new InputValidationError();
  return fields;
}

export function parseMilestoneInput(input) {
  assertRecord(input);
  assertKeys(input, new Set(["name", "description", "dueDate", "position"]));
  const position = input.position ?? 0;
  if (!Number.isSafeInteger(position) || position < 0) throw new InputValidationError();
  return {
    name: text(input.name, { max: 160 }),
    description: text(input.description, { max: 12000, optional: true, nullable: true }),
    dueDate: dateOnly(input.dueDate, true),
    position
  };
}

export function parseMilestonePatch(input) {
  assertRecord(input);
  assertKeys(input, new Set(["name", "description", "dueDate", "position", "archived"]));
  const fields = {};
  if (Object.hasOwn(input, "name")) fields.name = text(input.name, { max: 160 });
  if (Object.hasOwn(input, "description")) fields.description = text(input.description, { max: 12000, nullable: true });
  if (Object.hasOwn(input, "dueDate")) fields.dueDate = dateOnly(input.dueDate, true);
  if (Object.hasOwn(input, "position")) {
    if (!Number.isSafeInteger(input.position) || input.position < 0) throw new InputValidationError();
    fields.position = input.position;
  }
  if (Object.hasOwn(input, "archived")) {
    if (typeof input.archived !== "boolean") throw new InputValidationError();
    fields.archived = input.archived;
  }
  if (!Object.keys(fields).length) throw new InputValidationError();
  return fields;
}

export function parseTaskCreateInput(input) {
  assertRecord(input);
  assertKeys(input, new Set(["title", "description", "status", "priority", "milestoneId", "parentTaskId", "assigneeUserId", "dueDate"]));
  return {
    title: text(input.title, { max: 240 }),
    description: text(input.description, { max: 12000, optional: true, nullable: true }),
    status: enumValue(input.status, STATUSES, true) ?? "todo",
    priority: enumValue(input.priority, PRIORITIES, true) ?? "normal",
    milestoneId: uuidOrNull(input.milestoneId, true),
    parentTaskId: uuidOrNull(input.parentTaskId, true),
    assigneeUserId: uuidOrNull(input.assigneeUserId, true),
    dueDate: dateOnly(input.dueDate, true)
  };
}

export function parseTaskPatch(input) {
  assertRecord(input);
  assertKeys(input, new Set(["expectedVersion", "title", "description", "status", "priority", "milestoneId", "parentTaskId", "assigneeUserId", "dueDate", "archived"]));
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) throw new InputValidationError();
  const fields = {};
  if (Object.hasOwn(input, "title")) fields.title = text(input.title, { max: 240 });
  if (Object.hasOwn(input, "description")) fields.description = text(input.description, { max: 12000, nullable: true });
  if (Object.hasOwn(input, "status")) fields.status = enumValue(input.status, STATUSES);
  if (Object.hasOwn(input, "priority")) fields.priority = enumValue(input.priority, PRIORITIES);
  if (Object.hasOwn(input, "milestoneId")) fields.milestoneId = uuidOrNull(input.milestoneId, true);
  if (Object.hasOwn(input, "parentTaskId")) fields.parentTaskId = uuidOrNull(input.parentTaskId, true);
  if (Object.hasOwn(input, "assigneeUserId")) fields.assigneeUserId = uuidOrNull(input.assigneeUserId, true);
  if (Object.hasOwn(input, "dueDate")) fields.dueDate = dateOnly(input.dueDate, true);
  if (Object.hasOwn(input, "archived")) {
    if (typeof input.archived !== "boolean") throw new InputValidationError();
    fields.archived = input.archived;
  }
  if (!Object.keys(fields).length) throw new InputValidationError();
  return { expectedVersion: input.expectedVersion, fields };
}

export function parseCommentInput(input) {
  assertRecord(input);
  assertKeys(input, new Set(["body"]));
  return { body: text(input.body, { max: 10000 }) };
}

export function parseListLimit(value) {
  if (value === undefined) return 50;
  const parsed = typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new InputValidationError();
  return parsed;
}

export function parseListLimitQuery(query = {}) {
  if (typeof query === "string" || query === undefined) return parseListLimit(query);
  assertRecord(query);
  assertKeys(query, new Set(["limit"]));
  return parseListLimit(query.limit);
}

export function parseListPage(query = {}) {
  if (query === null || typeof query !== "object" || Array.isArray(query)) throw new InputValidationError();
  for (const key of Object.keys(query)) {
    if (key !== "limit" && key !== "cursor") throw new InputValidationError();
  }
  return { limit: parseListLimit(query.limit), cursor: parseTimestampCursor(query.cursor) };
}

export function parseTimestampCursor(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new InputValidationError();
  }
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    const cursor = JSON.parse(decoded);
    if (!record(cursor) || typeof cursor.createdAt !== "string" || typeof cursor.id !== "string" ||
        !UUID.test(cursor.id) || !ISO_TIMESTAMP.test(cursor.createdAt) || !Number.isFinite(Date.parse(cursor.createdAt))) {
      throw new InputValidationError();
    }
    return { createdAt: cursor.createdAt, id: cursor.id.toLowerCase() };
  } catch (error) {
    if (error instanceof InputValidationError) throw error;
    throw new InputValidationError();
  }
}

export function makeTimestampCursor(row) {
  if (typeof row?.cursor_created_at !== "string" || typeof row?.id !== "string" || !UUID.test(row.id)) {
    throw new TypeError("A timestamp and UUID are required to create a page cursor.");
  }
  return Buffer.from(JSON.stringify({ createdAt: row.cursor_created_at, id: row.id })).toString("base64url");
}
