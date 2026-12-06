const TEAM_ROLES = new Set(["lead", "member"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class TeamInputError extends Error {
  constructor() { super("Request data is invalid."); this.name = "TeamInputError"; this.code = "INVALID_REQUEST"; }
}

function assertObject(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some((key) => !allowed.has(key))) throw new TeamInputError();
}

function normalizeName(value) {
  if (typeof value !== "string") throw new TeamInputError();
  const normalized = value.trim();
  if (!normalized || normalized.length > 120) throw new TeamInputError();
  return normalized;
}

function normalizeDescription(value, optional) {
  if (value === undefined && optional) return null;
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 4000) throw new TeamInputError();
  return value.trim();
}

export function parseTeamInput(input) {
  assertObject(input, new Set(["name", "description"]));
  return { name: normalizeName(input.name), description: normalizeDescription(input.description, true) };
}

export function parseTeamPatch(input) {
  assertObject(input, new Set(["name", "description"]));
  const fields = {};
  if (Object.hasOwn(input, "name")) fields.name = normalizeName(input.name);
  if (Object.hasOwn(input, "description")) fields.description = normalizeDescription(input.description, false);
  if (!Object.keys(fields).length) throw new TeamInputError();
  return fields;
}

export function parseTeamId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new TeamInputError();
  return value.toLowerCase();
}

export function parseTeamMemberInput(input) {
  assertObject(input, new Set(["userId", "role"]));
  if (typeof input.userId !== "string" || !UUID.test(input.userId) ||
      typeof input.role !== "string" || !TEAM_ROLES.has(input.role)) throw new TeamInputError();
  return { userId: input.userId.toLowerCase(), role: input.role };
}

export function parseTeamRolePatch(input) {
  assertObject(input, new Set(["role"]));
  if (typeof input.role !== "string" || !TEAM_ROLES.has(input.role)) throw new TeamInputError();
  return { role: input.role };
}

function parseStrictQueryInt(value, defaultValue) {
  if (value === undefined) return defaultValue;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d{1,7}$/.test(value)) return Number(value);
  return NaN;
}

export function parseTeamListQuery(query = {}) {
  assertObject(query, new Set(["limit", "offset"]));
  const limit = parseStrictQueryInt(query.limit, 50);
  const offset = parseStrictQueryInt(query.offset, 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw new TeamInputError();
  return { limit, offset };
}
