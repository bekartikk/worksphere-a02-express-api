import test from "node:test";
import assert from "node:assert/strict";
import { createConcurrencyLimiter, hashPassword, PasswordWorkCapacityError, verifyPassword } from "../../src/auth/passwords.js";

const password = "a long, nontrivial test password";

test("password hashes use a versioned scrypt format with explicit parameters and random salts", async () => {
  const first = await hashPassword(password);
  const second = await hashPassword(password);

  assert.match(first, /^scrypt\$v1\$N=32768,r=8,p=1,keylen=64\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/);
  assert.notEqual(first, second);
  assert.notEqual(first.split("$")[3], second.split("$")[3]);
  assert.equal(first.includes(password), false);
});

test("password verification accepts the matching password and rejects a mismatch", async () => {
  const hash = await hashPassword(password);

  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword("a different password", hash), false);
});

test("password verification rejects malformed hashes and unsupported scrypt parameters", async () => {
  const hash = await hashPassword(password);
  const fields = hash.split("$");
  const unsupportedVersion = [...fields];
  unsupportedVersion[1] = "v2";
  const unsafeCost = [...fields];
  unsafeCost[2] = "N=999999999999,r=8,p=1,keylen=64";
  const malformedParameters = [...fields];
  malformedParameters[2] = "N=32768,r=8,p=1,keylen=64-extra";
  const malformedSalt = [...fields];
  malformedSalt[3] = `${fields[3]}=`;
  const malformedDerivedHash = [...fields];
  malformedDerivedHash[4] = fields[4].slice(1);

  for (const malformed of [
    "",
    "scrypt$v1$N=32768,r=8,p=1,keylen=64$not-base64$short",
    unsupportedVersion.join("$"),
    unsafeCost.join("$"),
    malformedParameters.join("$"),
    malformedSalt.join("$"),
    malformedDerivedHash.join("$"),
    `scrypt$${"x".repeat(512)}`,
    `${hash}$extra`
  ]) {
    assert.equal(await verifyPassword(password, malformed), false);
  }
});

test("password hashing rejects empty, non-string, and oversized inputs", async () => {
  await assert.rejects(hashPassword(""), TypeError);
  await assert.rejects(hashPassword(42), TypeError);
  await assert.rejects(hashPassword("x".repeat(1025)), TypeError);
  assert.equal(await verifyPassword("x".repeat(1025), "invalid"), false);
});

test("bounded password work limits concurrent scrypt tasks and rejects excess queueing", async () => {
  const runLimited = createConcurrencyLimiter({ maxConcurrent: 2, maxQueued: 2 });
  let active = 0;
  let maximumActive = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const operation = () => runLimited(async () => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    await gate;
    active--;
  });

  const pending = [operation(), operation(), operation(), operation()];
  await assert.rejects(operation(), PasswordWorkCapacityError);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maximumActive, 2);
  release();
  await Promise.all(pending);
  assert.equal(maximumActive, 2);
});
