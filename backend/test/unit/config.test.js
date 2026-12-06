import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import express from "express";
import { createCorsMiddleware, resolveCorsOrigins } from "../../src/config/cors.js";
import {
  classifyEnvironment, createAuthServiceProcessEnvironment,
  createBusinessProcessEnvironment, createColocatedAuthServiceProcessEnvironment,
  resolveAuthReadinessRequired, resolveBusinessPort,
  resolveBusinessEnvironment, resolveLauncherAuthReadinessSetting
} from "../../src/config/environment.js";

test("production starts without an unverified proxy allowlist and trusts no forwarded headers", () => {
  const envModuleUrl = new URL("../../src/config/env.js", import.meta.url).href;
  const source = `
    import { env } from ${JSON.stringify(envModuleUrl)};
    if (env.nodeEnv !== "production" || env.trustedProxyAddresses.length !== 0) process.exit(1);
  `;
  const childEnvironment = {
    NODE_ENV: "production",
    CORS_ORIGINS: "https://app.example",
    AUTH_SERVICE_ORIGIN: "https://auth.internal"
  };
  for (const name of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"]) {
    if (typeof process.env[name] === "string") childEnvironment[name] = process.env[name];
  }

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: process.cwd(),
    env: childEnvironment,
    encoding: "utf8"
  });
  assert.equal(child.error, undefined, "isolated production config process should start");
  assert.equal(child.status, 0, child.stderr);
});

test("environment classification requires one of the explicit supported values", () => {
  for (const value of ["development", "test", "production"]) {
    assert.equal(classifyEnvironment(value), value);
  }
  for (const value of [undefined, "", "staging", "prod", "Production"]) {
    assert.throws(() => classifyEnvironment(value), /Set NODE_ENV explicitly/);
  }
});

test("service launch environments isolate business and auth credentials before child startup", () => {
  const source = {
    WORKSPHERE_AUTH_DATABASE_URL: "private-db-value",
    WORKSPHERE_AUTH_TICKET_KEY: "private-key-value",
    WORKSPHERE_AUTH_TICKET_KEY_ID: "private-key-id",
    WORKSPHERE_AUTH_TICKET_AUDIENCE: "private-audience",
    WORKSPHERE_AUTH_REFRESH_TOKENS: "1",
    WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH: "C:\\certs\\auth-ca.pem",
    WORKSPHERE_DATABASE_CA_CERT_PATH: "C:\\certs\\business-ca.pem",
    WORKSPHERE_AUTH_ENVIRONMENT_ID: "dev-local",
    WORKSPHERE_AUTH_EXPECTED_DATABASE: "worksphere_local_test",
    WORKSPHERE_AUTH_BIND_ADDRESS: "10.0.0.4",
    WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES: "10.0.0.5",
    WORKSPHERE_TEST_AUTH_DATABASE_URL: "test-db-value",
    WORKSPHERE_TEST_AUTH_TICKET_KEY: "test-key-value",
    WORKSPHERE_TEST_AUTH_TICKET_KEY_ID: "test-key-id",
    WORKSPHERE_TEST_AUTH_TICKET_AUDIENCE: "test-audience",
    WORKSPHERE_TEST_AUTH_ENVIRONMENT_ID: "test-local",
    WORKSPHERE_TEST_AUTH_EXPECTED_DATABASE: "worksphere_local_test",
    DATABASE_URL: "business-db-value",
    API_PORT: "4000",
    NODE_ENV: "development"
  };
  const business = createBusinessProcessEnvironment(source);
  assert.equal(business.DATABASE_URL, "business-db-value");
  assert.equal(business.WORKSPHERE_AUTH_TICKET_KEY, undefined);
  assert.equal(business.WORKSPHERE_AUTH_DATABASE_URL, undefined);
  const auth = createAuthServiceProcessEnvironment(source);
  assert.equal(auth.WORKSPHERE_AUTH_TICKET_KEY, "private-key-value");
  assert.equal(auth.WORKSPHERE_AUTH_DATABASE_URL, "private-db-value");
  assert.equal(auth.DATABASE_URL, undefined);
  assert.equal(auth.WORKSPHERE_AUTH_EXPECTED_DATABASE, "worksphere_local_test");
  assert.equal(auth.WORKSPHERE_AUTH_REFRESH_TOKENS, "1");
  assert.equal(auth.WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH, "C:\\certs\\auth-ca.pem");
  assert.equal(business.WORKSPHERE_DATABASE_CA_CERT_PATH, "C:\\certs\\business-ca.pem");
  assert.equal(business.WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH, undefined);
  assert.equal(business.WORKSPHERE_AUTH_REFRESH_TOKENS, undefined);
  assert.equal(source.WORKSPHERE_AUTH_TICKET_KEY, "private-key-value", "the launcher filters child env without mutating its supervisor");
  assert.throws(() => resolveBusinessEnvironment(source), /received authentication-only environment settings/);
  assert.throws(() => resolveBusinessEnvironment({ WORKSPHERE_AUTH_REFRESH_TOKENS: "1" }), /received authentication-only environment settings/);
});

test("Render PORT takes precedence, validates strictly, and reaches the business child only", () => {
  assert.equal(resolveBusinessPort({ PORT: "10000", API_PORT: "4000" }), 10000);
  assert.equal(resolveBusinessPort({ API_PORT: "4100" }), 4100);
  assert.equal(resolveBusinessPort({}), 4000);
  for (const PORT of ["", "0", "65536", "4.5", " 10000", "10000x"]) {
    assert.throws(() => resolveBusinessPort({ PORT }), /integer TCP port/u);
  }
  const business = createBusinessProcessEnvironment({ PORT: "10000" });
  assert.equal(business.PORT, "10000");
  assert.equal(createAuthServiceProcessEnvironment({ PORT: "10000" }).PORT, undefined);
});

test("co-located auth launcher pins auth and gateway to loopback and ignores inherited mode flags", () => {
  const { environment, origin } = createColocatedAuthServiceProcessEnvironment({
    NODE_ENV: "production", AUTH_API_PORT: "4200",
    WORKSPHERE_AUTH_COLOCATED: "caller-value",
    WORKSPHERE_AUTH_BIND_ADDRESS: "10.0.0.8",
    WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES: "10.0.0.9"
  });
  assert.equal(origin, "http://127.0.0.1:4200");
  assert.equal(environment.WORKSPHERE_AUTH_COLOCATED, "1");
  assert.equal(environment.WORKSPHERE_AUTH_BIND_ADDRESS, "127.0.0.1");
  assert.equal(environment.WORKSPHERE_AUTH_TRUSTED_GATEWAY_ADDRESSES, "127.0.0.1");
  assert.equal(createAuthServiceProcessEnvironment({ WORKSPHERE_AUTH_COLOCATED: "1" }).WORKSPHERE_AUTH_COLOCATED, undefined);
  assert.throws(() => createColocatedAuthServiceProcessEnvironment({ AUTH_API_PORT: "70000" }), /AUTH_API_PORT must be an integer/u);
  assert.throws(() => createColocatedAuthServiceProcessEnvironment({ PORT: "4100" }), /must use different ports/u);
});

test("auth readiness is mandatory in production and launcher mode cannot disable it", () => {
  assert.equal(resolveAuthReadinessRequired("production", undefined), true);
  assert.equal(resolveAuthReadinessRequired("production", "0"), true);
  assert.equal(resolveAuthReadinessRequired("test", undefined), false);
  assert.equal(resolveAuthReadinessRequired("test", "1"), true);
  assert.equal(resolveLauncherAuthReadinessSetting("both", { NODE_ENV: "test" }), "1");
  assert.equal(resolveLauncherAuthReadinessSetting("business", { NODE_ENV: "production", WORKSPHERE_AUTH_READINESS_REQUIRED: "0" }), "1");
  assert.equal(resolveLauncherAuthReadinessSetting("business", { NODE_ENV: "development" }), "0");
  assert.equal(resolveLauncherAuthReadinessSetting("business", { NODE_ENV: "development", WORKSPHERE_AUTH_READINESS_REQUIRED: "1" }), "1");
  assert.throws(() => resolveLauncherAuthReadinessSetting("business", {
    NODE_ENV: "production", WORKSPHERE_AUTH_READINESS_REQUIRED: "yes"
  }), /must be 0 or 1/u);
});

test("business launch environment forwards only the private attachment root setting", () => {
  const child = createBusinessProcessEnvironment({
    NODE_ENV: "development",
    WORKSPHERE_ATTACHMENT_STORAGE_ROOT: "C:\\Users\\test\\AppData\\Local\\Temp\\worksphere-private-attachments",
    ATTACHMENT_SCANNER_KEY: "must-not-be-forwarded"
  });
  assert.equal(child.WORKSPHERE_ATTACHMENT_STORAGE_ROOT, "C:\\Users\\test\\AppData\\Local\\Temp\\worksphere-private-attachments");
  assert.equal(child.ATTACHMENT_SCANNER_KEY, undefined);
});

test("business environment contains only allowlisted non-auth settings and never parses dotenv", async () => {
  const source = {
    NODE_ENV: "development",
    DATABASE_URL: "business-only-value",
    WORKSPHERE_AUTH_DATABASE_URL: "auth-only-value",
    WORKSPHERE_AUTH_TICKET_KEY: "auth-key-value",
    WORKSPHERE_AUTH_TICKET_AUDIENCE: "auth-audience",
    WORKSPHERE_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
    EXTRA_SECRET: "not-allowed"
  };
  assert.throws(() => resolveBusinessEnvironment(source), /received authentication-only environment settings/);
  const business = resolveBusinessEnvironment({
    NODE_ENV: "development", DATABASE_URL: "business-only-value",
    WORKSPHERE_TRUSTED_PROXY_ADDRESSES: "127.0.0.1", EXTRA_SECRET: "not-allowed"
  });
  assert.deepEqual(business, {
    NODE_ENV: "development", DATABASE_URL: "business-only-value",
    WORKSPHERE_TRUSTED_PROXY_ADDRESSES: "127.0.0.1"
  });
});

test("development CORS defaults include the verified frontend origin", () => {
  assert.deepEqual(resolveCorsOrigins({ nodeEnv: "development" }), [
    "http://localhost:3000",
    "http://127.0.0.1:3100"
  ]);
});

test("legacy CORS_ORIGIN remains allowed alongside local frontend origins", () => {
  assert.deepEqual(resolveCorsOrigins({
    nodeEnv: "development",
    corsOrigin: "http://localhost:4001"
  }), [
    "http://localhost:4001",
    "http://localhost:3000",
    "http://127.0.0.1:3100"
  ]);
});

test("explicit CORS_ORIGINS is an exact allowlist", () => {
  assert.deepEqual(resolveCorsOrigins({
    nodeEnv: "production",
    corsOrigins: "https://worksphere.example, https://admin.example"
  }), ["https://worksphere.example", "https://admin.example"]);
});

test("production requires a non-empty explicit allowlist", () => {
  assert.throws(() => resolveCorsOrigins({ nodeEnv: "production" }), /requires an explicit/);
  assert.deepEqual(resolveCorsOrigins({
    nodeEnv: "production",
    corsOrigin: "https://worksphere.example"
  }), ["https://worksphere.example"]);
});

test("test and production require an explicit CORS allowlist and never fall back to dev origins", () => {
  for (const nodeEnv of ["test", "production"]) {
    assert.throws(() => resolveCorsOrigins({ nodeEnv }), /requires an explicit CORS/);
    assert.deepEqual(resolveCorsOrigins({ nodeEnv, corsOrigins: "https://app.example" }), ["https://app.example"]);
  }
  assert.throws(() => resolveCorsOrigins({ nodeEnv: "staging" }), /Set NODE_ENV explicitly/);
});

test("HTTP CORS responses allow only exact configured origins", async (t) => {
  const app = express();
  app.use(createCorsMiddleware(["http://localhost:3000", "http://127.0.0.1:3100"]));
  app.get("/probe", (_req, res) => res.json({ ok: true }));
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/probe`;
  for (const origin of ["http://127.0.0.1:3100", "http://localhost:3000"]) {
    const response = await requestOrigin(url, origin);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["access-control-allow-origin"], origin);
    assert.equal(response.headers["access-control-allow-credentials"], "true");
  }
  for (const origin of ["http://localhost:3100", "http://127.0.0.1:3000", "https://untrusted.example"]) {
    const response = await requestOrigin(url, origin);
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }
});

function requestOrigin(url, origin) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = httpRequest({ hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, headers: { Origin: origin } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response));
    });
    request.on("error", reject);
    request.end();
  });
}

test("invalid and wildcard CORS origins are rejected", () => {
  assert.throws(() => resolveCorsOrigins({ nodeEnv: "development", corsOrigins: "*" }));
  assert.throws(() => resolveCorsOrigins({ nodeEnv: "development", corsOrigins: "http://localhost:3100/path" }));
});
