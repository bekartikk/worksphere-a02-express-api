import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createVerifiedPostgresPoolOptions } from "../src/postgres-tls.js";
import {
  buildPostgresMaintenanceStore,
  buildPostgresOutboxStore,
} from "../src/runtime.js";

test("worker PostgreSQL options verify the certificate chain and URL hostname by default", async () => {
  const options = await createVerifiedPostgresPoolOptions(
    "postgresql://worker:example@db.example.test:5432/worksphere"
  );

  assert.equal(options.ssl.rejectUnauthorized, true);
  assert.equal(options.ssl.servername, "db.example.test");
  assert.equal(Object.hasOwn(options.ssl, "ca"), false);
});

test("worker PostgreSQL options load an explicit CA bundle without weakening verification", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worksphere-pg-ca-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caPath = path.join(directory, "root.crt");
  const bundle = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n";
  await writeFile(caPath, bundle, "utf8");

  const options = await createVerifiedPostgresPoolOptions(
    "postgresql://worker:example@db.example.test:5432/worksphere",
    caPath
  );

  assert.equal(options.ssl.rejectUnauthorized, true);
  assert.equal(options.ssl.servername, "db.example.test");
  assert.deepEqual(options.ssl.ca, await readFile(caPath));
});

test("worker PostgreSQL stores pass verified TLS options into both pg pool factories", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worksphere-pg-ca-factory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caPath = path.join(directory, "root.crt");
  await writeFile(caPath, "test CA bundle", "utf8");
  const seen = [];
  const poolFactory = async (_url, options) => {
    seen.push(options);
    return { on() {}, async query() { return { rows: [] }; }, async end() {} };
  };
  const url = "postgresql://worker@db.example.test/worksphere";

  const outbox = await buildPostgresOutboxStore(url, { poolFactory, caCertPath: caPath });
  const maintenance = await buildPostgresMaintenanceStore(url, { poolFactory, caCertPath: caPath });
  await outbox.close();
  await maintenance.close();

  assert.equal(seen.length, 2);
  for (const options of seen) {
    assert.equal(options.ssl.rejectUnauthorized, true);
    assert.equal(options.ssl.servername, "db.example.test");
    assert.deepEqual(options.ssl.ca, await readFile(caPath));
  }
});

test("worker PostgreSQL URLs cannot override verified TLS with connection-string options", async () => {
  for (const query of [
    "sslmode=disable",
    "sslmode=prefer",
    "sslmode=require",
    "sslmode=verify-ca",
    "sslmode=no-verify",
    "sslrootcert=%2Ftmp%2Fother.crt",
    "ssl=false"
  ]) {
    await assert.rejects(
      createVerifiedPostgresPoolOptions(
        `postgresql://worker:example@db.example.test:5432/worksphere?${query}`
      ),
      /must not contain TLS query parameters/
    );
  }
});

test("worker PostgreSQL CA configuration rejects relative, missing, and empty bundles", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "worksphere-pg-ca-invalid-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emptyPath = path.join(directory, "empty.crt");
  await writeFile(emptyPath, "", "utf8");

  await assert.rejects(
    createVerifiedPostgresPoolOptions(
      "postgresql://worker@db.example.test/worksphere",
      "relative/root.crt"
    ),
    /must be an absolute path/
  );
  await assert.rejects(
    createVerifiedPostgresPoolOptions(
      "postgresql://worker@db.example.test/worksphere",
      path.join(directory, "missing.crt")
    ),
    /must identify a readable CA bundle/
  );
  await assert.rejects(
    createVerifiedPostgresPoolOptions(
      "postgresql://worker@db.example.test/worksphere",
      emptyPath
    ),
    /must identify a non-empty CA bundle/
  );
});
