import { createHmac, randomBytes } from "node:crypto";

export const ANALYTICS_ISSUER = "worksphere-business-api";
export const ANALYTICS_AUDIENCE = "worksphere-analytics-service";
export const ANALYTICS_ALLOWED_ROLES = Object.freeze(["owner", "admin", "manager"]);

const ANALYTICS_ROLE_SET = new Set(ANALYTICS_ALLOWED_ROLES);
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SESSION_HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_TTL_SECONDS = 300;

export class AnalyticsSigningConfigError extends Error {
  constructor(message = "Analytics service signing configuration is invalid.") {
    super(message);
    this.name = "AnalyticsSigningConfigError";
  }
}

export function decodeAnalyticsSigningKey(value) {
  if (Buffer.isBuffer(value)) {
    if (value.length < 32) throw new AnalyticsSigningConfigError();
    return Buffer.from(value);
  }
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new AnalyticsSigningConfigError();
  }
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) {
    key.fill(0);
    throw new AnalyticsSigningConfigError();
  }
  return key;
}

export function signAnalyticsServiceContext({
  keyId,
  signingKey,
  actorUserId,
  sessionTokenHash,
  organizationId,
  role,
  issuer = ANALYTICS_ISSUER,
  audience = ANALYTICS_AUDIENCE,
  issuedAtSeconds = Math.floor(Date.now() / 1000),
  ttlSeconds = 60,
  nonceHex = randomBytes(32).toString("hex")
}) {
  if (!KEY_ID_PATTERN.test(keyId ?? "")) throw new AnalyticsSigningConfigError();
  const keyBuffer = decodeAnalyticsSigningKey(signingKey);
  const canonicalActor = typeof actorUserId === "string" ? actorUserId.trim().toLowerCase() : "";
  const canonicalOrg = typeof organizationId === "string" ? organizationId.trim().toLowerCase() : "";
  const canonicalSessionHash = typeof sessionTokenHash === "string" ? sessionTokenHash.trim().toLowerCase() : "";
  if (!UUID_PATTERN.test(canonicalActor) || !UUID_PATTERN.test(canonicalOrg)) {
    throw new TypeError("Valid actorUserId and organizationId UUIDs are required.");
  }
  if (!SESSION_HASH_PATTERN.test(canonicalSessionHash)) {
    throw new TypeError("Valid 64-hex sessionTokenHash digest is required.");
  }
  if (!ANALYTICS_ROLE_SET.has(role)) {
    throw new TypeError("Role is not permitted for organization analytics.");
  }
  if (!Number.isSafeInteger(issuedAtSeconds) || !Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new TypeError("Invalid analytics token lifetime.");
  }
  if (typeof nonceHex !== "string" || !/^[0-9a-f]{64}$/.test(nonceHex)) {
    throw new TypeError("Invalid analytics token nonce.");
  }

  // Canonical key order matches Python json.dumps(..., separators=(",", ":"), sort_keys=True).
  const claims = {
    actor_user_id: canonicalActor,
    aud: audience,
    exp: issuedAtSeconds + ttlSeconds,
    iat: issuedAtSeconds,
    iss: issuer,
    key_id: keyId,
    nonce: nonceHex,
    organization_id: canonicalOrg,
    role,
    session_token_hash: canonicalSessionHash,
    v: 1
  };
  const payloadSegment = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const mac = createHmac("sha256", keyBuffer).update(payloadSegment, "ascii").digest("base64url");
  return `${payloadSegment}.${mac}`;
}
