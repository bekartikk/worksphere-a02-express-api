import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { IntegrationSecurityError } from "./security.js";

const ENVELOPE_VERSION = 1;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function decodeEncryptionKey(rawKey) {
  if (Buffer.isBuffer(rawKey)) {
    if (rawKey.length !== 32) throw new Error("Integration encryption key must be exactly 32 bytes.");
    return Buffer.from(rawKey);
  }
  if (typeof rawKey !== "string" || !/^[A-Za-z0-9_-]{43}=?$/.test(rawKey.trim())) {
    throw new Error("Integration encryption key must be a 32-byte base64url string.");
  }
  const decoded = Buffer.from(rawKey.trim(), "base64url");
  if (decoded.length !== 32) {
    throw new Error("Integration encryption key decoded length must be 32 bytes.");
  }
  return decoded;
}

function buildAad({ organizationId, provider, keyId }) {
  return Buffer.from(`worksphere:integration-secret:v1:${organizationId}:${provider}:${keyId}`, "utf8");
}

/**
 * Envelope AES-256-GCM cipher binding encrypted webhook signing secrets to
 * tenant (organizationId), provider, and active encryption keyId.
 */
export function createIntegrationSecretCipher({ activeKeyId, activeKey, keyring = {} } = {}) {
  if (typeof activeKeyId !== "string" || !KEY_ID_PATTERN.test(activeKeyId)) {
    throw new TypeError("activeKeyId must match ^[A-Za-z0-9_-]{1,64}$.");
  }
  const normalizedKeys = new Map();
  normalizedKeys.set(activeKeyId, decodeEncryptionKey(activeKey));
  for (const [id, value] of Object.entries(keyring ?? {})) {
    if (!KEY_ID_PATTERN.test(id)) throw new TypeError(`Invalid keyring keyId: ${id}`);
    normalizedKeys.set(id, decodeEncryptionKey(value));
  }

  return Object.freeze({
    activeKeyId,
    encrypt({ plaintextSecret, organizationId, provider }) {
      if (typeof plaintextSecret !== "string" || plaintextSecret.length < 16) {
        throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Signing secret must be at least 16 characters.");
      }
      const key = normalizedKeys.get(activeKeyId);
      const iv = randomBytes(IV_LENGTH);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(buildAad({ organizationId, provider, keyId: activeKeyId }));
      const ciphertext = Buffer.concat([cipher.update(plaintextSecret, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        keyId: activeKeyId,
        envelope: Buffer.concat([Buffer.from([ENVELOPE_VERSION]), iv, tag, ciphertext])
      };
    },
    decrypt({ envelope, keyId, organizationId, provider }) {
      if (!Buffer.isBuffer(envelope) || envelope.length < 1 + IV_LENGTH + AUTH_TAG_LENGTH + 16) {
        throw new IntegrationSecurityError(503, "INTEGRATIONS_UNAVAILABLE", "Stored integration secret envelope is malformed.");
      }
      if (envelope[0] !== ENVELOPE_VERSION) {
        throw new IntegrationSecurityError(503, "INTEGRATIONS_UNAVAILABLE", "Unsupported secret envelope version.");
      }
      const key = normalizedKeys.get(keyId);
      if (!key) {
        throw new IntegrationSecurityError(503, "INTEGRATIONS_UNAVAILABLE", "Integration decryption key is unavailable.");
      }
      const iv = envelope.subarray(1, 1 + IV_LENGTH);
      const tag = envelope.subarray(1 + IV_LENGTH, 1 + IV_LENGTH + AUTH_TAG_LENGTH);
      const ciphertext = envelope.subarray(1 + IV_LENGTH + AUTH_TAG_LENGTH);
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(buildAad({ organizationId, provider, keyId }));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      } catch {
        throw new IntegrationSecurityError(503, "INTEGRATIONS_UNAVAILABLE", "Failed to verify stored integration secret.");
      }
    }
  });
}
