import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createLoginTicket, decodeTicketKey, loginTicketPayload, LOGIN_TICKET_TTL_MS } from "../../src/auth/login-tickets.js";

const key = Buffer.alloc(32, 19);
const tokenHash = Buffer.alloc(32, 4);
const userId = "11111111-1111-4111-8111-111111111111";
const audience = "worksphere:test:worksphere_local_test";

test("login ticket signs canonical identity, token digest, expiry, nonce, and key id with HMAC-SHA-256", () => {
  const nonce = Buffer.alloc(32, 2);
  const ticket = createLoginTicket({ userId: userId.toUpperCase(), tokenHash, audience, keyId: "key_1", key, now: () => 1_000, nonce });
  assert.equal(ticket.expiresAtMs, 1_000 + LOGIN_TICKET_TTL_MS);
  assert.equal(ticket.nonceHex, nonce.toString("hex"));
  const expectedPayload = `worksphere-login-v1\nkey_1\n${audience}\n${userId}\n${tokenHash.toString("hex")}\n31000\n${nonce.toString("hex")}`;
  assert.equal(loginTicketPayload({ userId, tokenHash, audience, keyId: ticket.keyId, expiresAtMs: ticket.expiresAtMs, nonceHex: ticket.nonceHex }), expectedPayload);
  assert.deepEqual(ticket.mac, createHmac("sha256", key).update(expectedPayload, "utf8").digest());
  assert.equal(ticket.mac.length, 32);
});

test("ticket rejects malformed UUID, digest, nonce, expiry, key id, and signing key", () => {
  const valid = { userId, tokenHash, audience, keyId: "key_1", key, now: () => 1_000, nonce: Buffer.alloc(32) };
  for (const change of [
    { userId: "user-1" }, { tokenHash: Buffer.alloc(31) }, { keyId: "../key" }, { audience: "worksphere:test\nother" },
    { key: Buffer.alloc(31) }, { nonce: Buffer.alloc(31) }
  ]) assert.throws(() => createLoginTicket({ ...valid, ...change }));
  assert.throws(() => loginTicketPayload({ userId, tokenHash, audience, keyId: "key", expiresAtMs: NaN, nonceHex: "0".repeat(64) }));
});

test("a login ticket is cryptographically bound to its environment and database audience", () => {
  const common = { userId, tokenHash, keyId: "key_1", key, now: () => 1_000, nonce: Buffer.alloc(32, 9) };
  const local = createLoginTicket({ ...common, audience });
  const otherEnvironment = createLoginTicket({ ...common, audience: "worksphere:production:customer-db" });
  assert.notDeepEqual(local.mac, otherEnvironment.mac);
  const productionPayload = loginTicketPayload({
    userId, tokenHash, keyId: "key_1", expiresAtMs: local.expiresAtMs,
    nonceHex: local.nonceHex, audience: "worksphere:production:customer-db"
  });
  assert.notDeepEqual(local.mac, createHmac("sha256", key).update(productionPayload, "utf8").digest(),
    "reusing the same key ID and secret does not make a local ticket valid for a different configured audience");
  assert.notEqual(
    loginTicketPayload({ userId, tokenHash, audience, keyId: "key_1", expiresAtMs: local.expiresAtMs, nonceHex: local.nonceHex }),
    loginTicketPayload({ userId, tokenHash, audience: "worksphere:production:customer-db", keyId: "key_1", expiresAtMs: local.expiresAtMs, nonceHex: local.nonceHex })
  );
});

test("auth service ticket key decoder accepts only canonical 32-byte base64url", () => {
  const encoded = key.toString("base64url");
  const decoded = decodeTicketKey(encoded);
  assert.deepEqual(decoded, key);
  decoded.fill(0);
  for (const value of [undefined, "short", "!".repeat(43), Buffer.alloc(31).toString("base64url")]) {
    assert.throws(() => decodeTicketKey(value), /configuration is invalid/);
  }
});
