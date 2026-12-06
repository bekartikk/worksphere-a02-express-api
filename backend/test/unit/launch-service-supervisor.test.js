import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { startServiceSupervisor } from "../../src/process-supervisor.js";
import {
  createAuthServiceProcessEnvironment,
  createBusinessProcessEnvironment,
} from "../../src/config/environment.js";

function makeFakeProcess() {
  const processObject = new EventEmitter();
  const exits = [];
  processObject.exit = (code) => exits.push(code);
  return { processObject, exits };
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signals = [];
  child.kill = (signal) => {
    child.signals.push(signal);
    return true;
  };
  return child;
}

function makeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimeoutFn(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeoutFn(id) { timers.delete(id); },
    fire(id) {
      const timer = timers.get(id);
      assert.ok(timer, `expected timer ${id} to exist`);
      timers.delete(id);
      timer.callback();
    },
  };
}

const service = (name) => ({ name, command: "node", args: [`${name}.js`], options: {} });

test("first synchronous spawn failure finishes nonzero without starting a child", () => {
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();
  let spawnAttempts = 0;

  const supervisor = startServiceSupervisor({
    services: [service("business")],
    spawn() {
      spawnAttempts += 1;
      throw new Error("first spawn failed");
    },
    processObject,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
    logger: { error() {} },
  });

  assert.equal(spawnAttempts, 1);
  assert.equal(supervisor.children[0].child, null);
  assert.equal(supervisor.finished, true);
  assert.deepEqual(exits, [1]);
  assert.equal(timers.timers.size, 0);
});

test("second synchronous spawn failure stops the first child and waits for close", () => {
  const business = makeFakeChild();
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();
  let spawnAttempts = 0;

  const supervisor = startServiceSupervisor({
    services: [service("business"), service("auth")],
    spawn() {
      spawnAttempts += 1;
      if (spawnAttempts === 1) return business;
      throw new Error("second spawn failed");
    },
    processObject,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
    logger: { error() {} },
  });

  assert.equal(spawnAttempts, 2);
  assert.deepEqual(business.signals, ["SIGTERM"]);
  assert.deepEqual(exits, []);
  assert.equal(supervisor.finished, false);

  business.emit("close", 0, null);
  assert.deepEqual(exits, [1]);
  assert.equal(supervisor.finished, true);
  assert.equal(timers.timers.size, 0);
});

test("second synchronous spawn failure escalates when the first child never closes", () => {
  const business = makeFakeChild();
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();
  let spawnAttempts = 0;

  startServiceSupervisor({
    services: [service("business"), service("auth")],
    spawn() {
      spawnAttempts += 1;
      if (spawnAttempts === 1) return business;
      throw new Error("second spawn failed");
    },
    processObject,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    gracePeriodMs: 50,
    killWaitMs: 10,
    exit: (code) => exits.push(code),
    logger: { error() {} },
  });

  assert.deepEqual(business.signals, ["SIGTERM"]);
  assert.deepEqual(exits, []);

  const graceTimer = [...timers.timers.keys()][0];
  timers.fire(graceTimer);
  assert.deepEqual(business.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(exits, []);

  const killWaitTimer = [...timers.timers.keys()][0];
  timers.fire(killWaitTimer);
  assert.deepEqual(exits, [1]);
  assert.equal(timers.timers.size, 0);
});

test("signal shutdown forwards the received signal to every live child and waits for close", () => {
  const children = [makeFakeChild(), makeFakeChild()];
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();
  let index = 0;

  const supervisor = startServiceSupervisor({
    services: [service("business"), service("auth")],
    spawn: () => children[index++],
    processObject,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
  });

  processObject.emit("SIGTERM");
  assert.deepEqual([...timers.timers.values()].map(({ delay }) => delay), [12_000]);
  assert.deepEqual(children.map((child) => child.signals), [["SIGTERM"], ["SIGTERM"]]);
  assert.equal(supervisor.shuttingDown, true);
  assert.deepEqual(exits, []);
  children[0].emit("close", 0, null);
  assert.deepEqual(exits, []);
  children[1].emit("close", 0, null);
  assert.deepEqual(exits, [0]);
  assert.equal(supervisor.finished, true);
  assert.equal(timers.timers.size, 0);
});

test("repeated shutdown signals are idempotent", () => {
  const child = makeFakeChild();
  const { processObject } = makeFakeProcess();
  const timers = makeTimers();

  startServiceSupervisor({
    services: [service("business")], spawn: () => child, processObject,
    setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn,
    exit: () => {},
  });
  processObject.emit("SIGINT");
  processObject.emit("SIGTERM");
  assert.deepEqual(child.signals, ["SIGINT"]);
});

test("unexpected child close stops its sibling and exits nonzero after sibling close", () => {
  const business = makeFakeChild();
  const auth = makeFakeChild();
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();
  let index = 0;

  startServiceSupervisor({
    services: [service("business"), service("auth")],
    spawn: () => [business, auth][index++],
    processObject,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
  });
  business.emit("close", 0, null);
  assert.deepEqual(auth.signals, ["SIGTERM"]);
  assert.deepEqual(exits, []);
  auth.emit("close", 0, null);
  assert.deepEqual(exits, [1]);
});

test("child error initiates sibling shutdown and waits for close", () => {
  const business = makeFakeChild();
  const auth = makeFakeChild();
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();
  let index = 0;

  startServiceSupervisor({
    services: [service("business"), service("auth")],
    spawn: () => [business, auth][index++],
    processObject,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
    logger: { error() {} },
  });
  business.emit("error", new Error("spawn failed"));
  assert.deepEqual(auth.signals, ["SIGTERM"]);
  assert.deepEqual(exits, []);
  business.emit("close", -2, null);
  auth.emit("close", 0, null);
  assert.deepEqual(exits, [1]);
});

test("grace timeout sends SIGKILL and waits for close", () => {
  const child = makeFakeChild();
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();

  startServiceSupervisor({
    services: [service("business")], spawn: () => child, processObject,
    setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn,
    gracePeriodMs: 50, killWaitMs: 10, exit: (code) => exits.push(code),
  });
  processObject.emit("SIGTERM");
  const graceTimer = [...timers.timers.keys()][0];
  timers.fire(graceTimer);
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(exits, []);
  child.emit("close", null, "SIGKILL");
  assert.deepEqual(exits, [1]);
  assert.equal(timers.timers.size, 0);
});

test("post-SIGKILL timeout bounds shutdown if a child never closes", () => {
  const child = makeFakeChild();
  const { processObject, exits } = makeFakeProcess();
  const timers = makeTimers();

  startServiceSupervisor({
    services: [service("business")], spawn: () => child, processObject,
    setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn,
    gracePeriodMs: 50, killWaitMs: 10, exit: (code) => exits.push(code),
  });
  processObject.emit("SIGTERM");
  timers.fire([...timers.timers.keys()][0]);
  timers.fire([...timers.timers.keys()][0]);
  assert.deepEqual(exits, [1]);
});

test("business and auth child environments remain isolated", () => {
  const source = {
    NODE_ENV: "production",
    DATABASE_URL: "business-db",
    WORKSPHERE_AUTH_DATABASE_URL: "auth-db",
    WORKSPHERE_AUTH_TICKET_KEY: "auth-key",
    WORKSPHERE_AUTH_TICKET_KEY_ID: "auth-key-id",
    WORKSPHERE_AUTH_ENVIRONMENT_ID: "auth-env",
    WORKSPHERE_AUTH_EXPECTED_DATABASE: "auth-database",
    WORKSPHERE_AUTH_REFRESH_TOKENS: "1",
    WORKSPHERE_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
    AUTH_SERVICE_ORIGIN: "http://127.0.0.1:4100",
  };
  const businessEnv = createBusinessProcessEnvironment(source);
  const authEnv = createAuthServiceProcessEnvironment(source);

  assert.equal(businessEnv.WORKSPHERE_AUTH_DATABASE_URL, undefined);
  assert.equal(businessEnv.WORKSPHERE_AUTH_TICKET_KEY, undefined);
  assert.equal(businessEnv.DATABASE_URL, "business-db");
  assert.equal(businessEnv.AUTH_SERVICE_ORIGIN, "http://127.0.0.1:4100");
  assert.equal(authEnv.WORKSPHERE_AUTH_DATABASE_URL, "auth-db");
  assert.equal(authEnv.WORKSPHERE_AUTH_TICKET_KEY, "auth-key");
  assert.equal(authEnv.WORKSPHERE_AUTH_REFRESH_TOKENS, "1");
  assert.equal(businessEnv.WORKSPHERE_AUTH_REFRESH_TOKENS, undefined);
});
