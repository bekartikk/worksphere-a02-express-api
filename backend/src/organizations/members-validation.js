const ALLOWED = new Set(["limit", "offset"]);
const ORGANIZATION_ROLES = new Set(["owner", "admin", "manager", "member"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class OrganizationMemberInputError extends Error {
  constructor() { super("Request data is invalid."); this.name = "OrganizationMemberInputError"; }
}

function assertPlainObject(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some((key) => !allowed.has(key))) throw new OrganizationMemberInputError();
}

function parseStrictQueryInt(value, defaultValue) {
  if (value === undefined) return defaultValue;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d{1,7}$/.test(value)) return Number(value);
  return NaN;
}

export function parseOrganizationMemberListQuery(query = {}) {
  assertPlainObject(query, ALLOWED);
  const limit = parseStrictQueryInt(query.limit, 50);
  const offset = parseStrictQueryInt(query.offset, 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw new OrganizationMemberInputError();
  return { limit, offset };
}

export function parseOrganizationCreateInput(input) {
  assertPlainObject(input, new Set(["name", "slug"]));
  if (typeof input.name !== "string" || typeof input.slug !== "string") throw new OrganizationMemberInputError();
  const name = input.name.trim();
  const slug = input.slug.trim().toLowerCase();
  if (!name || name.length > 160 || !slug || slug.length > 80 || !SLUG_PATTERN.test(slug)) {
    throw new OrganizationMemberInputError();
  }
  return { name, slug };
}

export function parseMemberUserId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new OrganizationMemberInputError();
  return value.toLowerCase();
}

export function parseMemberRolePatch(input) {
  assertPlainObject(input, new Set(["role"]));
  if (typeof input.role !== "string" || !ORGANIZATION_ROLES.has(input.role)) throw new OrganizationMemberInputError();
  return { role: input.role };
}
