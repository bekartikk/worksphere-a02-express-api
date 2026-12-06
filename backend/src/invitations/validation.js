const MEMBERSHIP_ROLES = new Set(["owner", "admin", "manager", "member"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export class InvitationInputError extends Error {
  constructor() { super("Request data is invalid."); this.name = "InvitationInputError"; this.code = "INVALID_REQUEST"; }
}

function assertObject(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some((key) => !allowed.has(key))) throw new InvitationInputError();
}

export function parseCreateInvitation(input) {
  assertObject(input, new Set(["email", "role"]));
  if (typeof input.email !== "string" || typeof input.role !== "string") throw new InvitationInputError();
  const email = input.email.trim().toLowerCase();
  if (email.length < 5 || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !MEMBERSHIP_ROLES.has(input.role)) throw new InvitationInputError();
  return { email, role: input.role };
}

export function parseAcceptInvitation(input) {
  assertObject(input, new Set(["token"]));
  if (typeof input.token !== "string" || !TOKEN.test(input.token)) throw new InvitationInputError();
  return { token: input.token };
}

export function parseInvitationId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new InvitationInputError();
  return value.toLowerCase();
}

function parseStrictQueryInt(value, defaultValue) {
  if (value === undefined) return defaultValue;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d{1,7}$/.test(value)) return Number(value);
  return NaN;
}

export function parseInvitationListQuery(query = {}) {
  assertObject(query, new Set(["limit", "offset", "status"]));
  const limit = parseStrictQueryInt(query.limit, 50);
  const offset = parseStrictQueryInt(query.offset, 0);
  const statuses = new Set(["pending", "accepted", "revoked", "expired"]);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 100000 ||
      (query.status !== undefined && !statuses.has(query.status))) throw new InvitationInputError();
  return { limit, offset, status: query.status ?? null };
}
