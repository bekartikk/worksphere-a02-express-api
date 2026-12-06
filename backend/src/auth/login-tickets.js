import { createHmac, randomBytes } from "node:crypto";

export const LOGIN_TICKET_TTL_MS = 30_000;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const AUDIENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,254}$/;

export function loginTicketPayload({ userId, tokenHash, audience, expiresAtMs, nonceHex, keyId }) {
  const canonicalUserId = typeof userId === "string" ? userId.toLowerCase() : "";
  if (!UUID_PATTERN.test(canonicalUserId) || !Buffer.isBuffer(tokenHash) || tokenHash.length !== 32 ||
      !Number.isSafeInteger(expiresAtMs) || !/^[0-9a-f]{64}$/.test(nonceHex ?? "") ||
      !KEY_ID_PATTERN.test(keyId ?? "") || !AUDIENCE_PATTERN.test(audience ?? "")) {
    throw new TypeError("Login ticket fields are invalid.");
  }
  return `worksphere-login-v1\n${keyId}\n${audience}\n${canonicalUserId}\n${tokenHash.toString("hex")}\n${expiresAtMs}\n${nonceHex}`;
}

export function createLoginTicket({ userId, tokenHash, audience, keyId, key, now = Date.now, nonce = randomBytes(32) }) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || !Buffer.isBuffer(nonce) || nonce.length !== 32) {
    throw new TypeError("Login ticket signing configuration is invalid.");
  }
  const expiresAtMs = now() + LOGIN_TICKET_TTL_MS;
  const nonceHex = nonce.toString("hex");
  const payload = loginTicketPayload({ userId, tokenHash, audience, expiresAtMs, nonceHex, keyId });
  const mac = createHmac("sha256", key).update(payload, "utf8").digest();
  return Object.freeze({ audience, expiresAtMs, nonceHex, keyId, mac });
}

export function decodeTicketKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error("Authentication ticket key configuration is invalid.");
  }
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) {
    key.fill(0);
    throw new Error("Authentication ticket key configuration is invalid.");
  }
  return key;
}
