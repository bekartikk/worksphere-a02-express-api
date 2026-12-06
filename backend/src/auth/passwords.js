import { promisify } from "node:util";
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

const scrypt = promisify(scryptCallback);
const SCRYPT_PROFILE = Object.freeze({
  version: "v1",
  N: 32768,
  r: 8,
  p: 1,
  keyLength: 64,
  saltLength: 16,
  maxmem: 64 * 1024 * 1024
});
const MAX_PASSWORD_BYTES = 1024;
const MAX_ENCODED_HASH_LENGTH = 192;

export class PasswordWorkCapacityError extends Error {
  constructor() {
    super("Password verification capacity is temporarily unavailable.");
    this.name = "PasswordWorkCapacityError";
  }
}

export function createConcurrencyLimiter({ maxConcurrent, maxQueued }) {
  let active = 0;
  const waiting = [];

  return async function runLimited(operation) {
    if (active >= maxConcurrent) {
      if (waiting.length >= maxQueued) throw new PasswordWorkCapacityError();
      await new Promise((resolve) => waiting.push(resolve));
    } else {
      active++;
    }

    try {
      return await operation();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const runScryptLimited = createConcurrencyLimiter({ maxConcurrent: 4, maxQueued: 32 });

function isValidPassword(password) {
  return typeof password === "string" && password.length > 0 &&
    Buffer.byteLength(password, "utf8") <= MAX_PASSWORD_BYTES;
}

function encodeBase64Url(buffer) {
  return buffer.toString("base64url");
}

function decodeCanonicalBase64Url(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return encodeBase64Url(decoded) === value ? decoded : null;
}

function parsePasswordHash(encodedHash) {
  if (typeof encodedHash !== "string" || encodedHash.length > MAX_ENCODED_HASH_LENGTH) return null;
  const fields = encodedHash.split("$");
  if (fields.length !== 5 || fields[0] !== "scrypt" || fields[1] !== SCRYPT_PROFILE.version) {
    return null;
  }

  const parameters = fields[2].match(/^N=(\d+),r=(\d+),p=(\d+),keylen=(\d+)$/);
  if (!parameters || parameters[1] !== String(SCRYPT_PROFILE.N) ||
      parameters[2] !== String(SCRYPT_PROFILE.r) ||
      parameters[3] !== String(SCRYPT_PROFILE.p) ||
      parameters[4] !== String(SCRYPT_PROFILE.keyLength)) {
    return null;
  }

  const salt = decodeCanonicalBase64Url(fields[3]);
  const expectedHash = decodeCanonicalBase64Url(fields[4]);
  if (!salt || salt.length !== SCRYPT_PROFILE.saltLength ||
      !expectedHash || expectedHash.length !== SCRYPT_PROFILE.keyLength) {
    return null;
  }
  return { salt, expectedHash };
}

async function deriveHash(password, salt) {
  return runScryptLimited(() => scrypt(password, salt, SCRYPT_PROFILE.keyLength, {
    N: SCRYPT_PROFILE.N,
    r: SCRYPT_PROFILE.r,
    p: SCRYPT_PROFILE.p,
    maxmem: SCRYPT_PROFILE.maxmem
  }));
}

export async function hashPassword(password) {
  if (!isValidPassword(password)) {
    throw new TypeError(`Password must be a non-empty string of at most ${MAX_PASSWORD_BYTES} UTF-8 bytes.`);
  }

  const salt = randomBytes(SCRYPT_PROFILE.saltLength);
  const derivedHash = await deriveHash(password, salt);
  try {
    const parameters = `N=${SCRYPT_PROFILE.N},r=${SCRYPT_PROFILE.r},p=${SCRYPT_PROFILE.p},keylen=${SCRYPT_PROFILE.keyLength}`;
    return `scrypt$${SCRYPT_PROFILE.version}$${parameters}$${encodeBase64Url(salt)}$${encodeBase64Url(derivedHash)}`;
  } finally {
    derivedHash.fill(0);
  }
}

export async function verifyPassword(password, encodedHash) {
  if (!isValidPassword(password)) return false;
  const parsed = parsePasswordHash(encodedHash);
  if (!parsed) return false;

  let candidateHash;
  try {
    candidateHash = await deriveHash(password, parsed.salt);
    return timingSafeEqual(candidateHash, parsed.expectedHash);
  } finally {
    candidateHash?.fill(0);
    parsed.expectedHash.fill(0);
    parsed.salt.fill(0);
  }
}
