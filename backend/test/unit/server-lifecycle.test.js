import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { installGracefulShutdown } from "../../src/server-lifecycle.js";

function createHarness({ closeResources = async () => {}, timeoutMs = 10_000 } = {}) {
  const processObject = new EventEmitter();
  const exits = [];
  const timers = [];
  let closeCalls = 0;
  let closeCallback;
  const server = {
    close(callback) { closeCalls++; closeCallback = callback; }
  };
  installGracefulShutdown({
    server,
    closeResources,
    processObject,
    setTimeoutFn(callback, delay) {
      const timer = { callback, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn(timer) { timer.cleared = true; },
    exit: (code) => exits.push(code),
    logger: { info() {}, error() {} },
    timeoutMs
  });
  return {
    processObject, exits, timers, get closeCalls() { return closeCalls; },
    completeServerClose(error = null) { closeCallback(error); }
  };
}

test("graceful shutdown runs once, drains resources after HTTP close and exits successfully", async () => {
  let resourcesClosed = 0;
  const harness = createHarness({ closeResources: async () => { resourcesClosed++; } });
  harness.processObject.emit("SIGTERM");
  harness.processObject.emit("SIGINT");
  assert.equal(harness.closeCalls, 1);
  assert.equal(resourcesClosed, 0);
  assert.deepEqual(harness.exits, []);
  harness.completeServerClose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resourcesClosed, 1);
  assert.deepEqual(harness.exits, [0]);
  assert.equal(harness.timers[0].delay, 10_000);
  assert.equal(harness.timers[0].cleared, true);
});

test("graceful shutdown exits unsuccessfully on resource failure or deadline expiry", async (t) => {
  await t.test("resource close failure", async () => {
    const harness = createHarness({ closeResources: async () => { throw new Error("internal detail"); } });
    harness.processObject.emit("SIGTERM");
    harness.completeServerClose();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(harness.exits, [1]);
    assert.equal(harness.timers[0].cleared, true);
  });

  await t.test("bounded close deadline", () => {
    const harness = createHarness();
    harness.processObject.emit("SIGTERM");
    harness.timers[0].callback();
    assert.deepEqual(harness.exits, [1]);
    harness.completeServerClose();
    return new Promise((resolve) => setImmediate(() => {
      assert.deepEqual(harness.exits, [1]);
      resolve();
    }));
  });
});
