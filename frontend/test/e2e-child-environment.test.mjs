import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createE2EChildEnvironment } from "../e2e/child-environment.mjs";

const parentEnvironment = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  USERPROFILE: process.env.USERPROFILE,
  APPDATA: process.env.APPDATA,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  WORKSPHERE_PARENT_SENTINEL_SECRET: "not-a-real-secret-sentinel",
  DATABASE_URL: "not-a-real-database-url-sentinel",
  AWS_ACCESS_KEY_ID: "not-a-real-cloud-key-sentinel"
};

const services = [
  {
    name: "playwright",
    variables: {
      NODE_ENV: "test",
      WORKSPHERE_E2E_REUSE_EXISTING_SERVERS: "1",
      WORKSPHERE_E2E_API_PORT: "4311",
      WORKSPHERE_E2E_WEB_PORT: "3101"
    }
  },
  {
    name: "mockApi",
    variables: { WORKSPHERE_MOCK_API_PORT: "4311" }
  },
  {
    name: "next",
    variables: {
      NODE_ENV: "development",
      WORKSPHERE_API_ORIGIN: "http://127.0.0.1:4311",
      NEXT_TELEMETRY_DISABLED: "1"
    }
  }
];

test("E2E child processes receive only platform and service-specific environment variables", () => {
  for (const service of services) {
    const environment = createE2EChildEnvironment(service.name, parentEnvironment, service.variables);
    const script = `
      const forbidden = ["WORKSPHERE_PARENT_SENTINEL_SECRET", "DATABASE_URL", "AWS_ACCESS_KEY_ID"];
      if (forbidden.some((name) => Object.hasOwn(process.env, name))) process.exit(31);
      const expected = ${JSON.stringify(service.variables)};
      if (Object.entries(expected).some(([name, value]) => process.env[name] !== value)) process.exit(32);
    `;
    const child = spawnSync(process.execPath, ["-e", script], { env: environment, encoding: "utf8" });

    assert.equal(child.error, undefined, `${service.name} child process should start`);
    assert.equal(child.status, 0, `${service.name} child should not inherit unrelated parent variables`);
    assert.equal(environment.PATH, parentEnvironment.PATH);
    if (parentEnvironment.SystemRoot !== undefined) assert.equal(environment.SystemRoot, parentEnvironment.SystemRoot);
  }
});

test("E2E child environments ignore unapproved service overrides", () => {
  const environment = createE2EChildEnvironment("next", parentEnvironment, {
    WORKSPHERE_API_ORIGIN: "http://127.0.0.1:4311",
    WORKSPHERE_PARENT_SENTINEL_SECRET: "must-not-be-forwarded"
  });

  assert.equal(environment.WORKSPHERE_API_ORIGIN, "http://127.0.0.1:4311");
  assert.equal(Object.hasOwn(environment, "WORKSPHERE_PARENT_SENTINEL_SECRET"), false);
  assert.equal(Object.hasOwn(environment, "DATABASE_URL"), false);
});
