import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { Readable, Writable } from "node:stream";
import { createServer, request as httpRequest } from "node:http";
import { createAttachmentsController } from "../../src/controllers/attachments-controller.js";
import { createAttachmentsRouter } from "../../src/routes/attachments.js";

class FakeResponse extends Writable {
  constructor() { super(); this.statusCode = null; this.headers = {}; this.body = null; this.chunks = []; }
  _write(chunk, _encoding, callback) { this.chunks.push(Buffer.from(chunk)); callback(); }
  status(code) { this.statusCode = code; return this; }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  json(body) { this.body = body; this.end(); return this; }
}

test("attachment controller streams private downloads with safe headers and no storage key", async () => {
  const controller = createAttachmentsController({ service: {
    async openDownload() {
      return {
        attachment: { filename: 'quarterly "plan".pdf', mediaType: "application/pdf", byteSize: 3 },
        stream: Readable.from([Buffer.from("pdf")])
      };
    }
  } });
  const response = new FakeResponse();
  await controller.download({ auth: {}, params: { organizationId: "org", attachmentId: "att" } }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "private, no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["content-type"], "application/pdf");
  assert.match(response.headers["content-disposition"], /^attachment; filename="attachment"; filename\*=UTF-8''/);
  assert.equal(Buffer.concat(response.chunks).toString(), "pdf");
  assert.doesNotMatch(JSON.stringify(response.body ?? {}), /storage_key|storageKey|physicalPath/i);
});

test("attachment controller returns only safe API errors", async () => {
  const controller = createAttachmentsController({ service: {
    async getMetadata() { const error = new Error("database URL and password"); error.status = 503; error.code = "SERVICE_UNAVAILABLE"; throw error; }
  } });
  const response = new FakeResponse();
  await controller.getMetadata({ auth: {}, params: { organizationId: "org", attachmentId: "att" } }, response);
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: { code: "SERVICE_UNAVAILABLE", message: "Attachment service is temporarily unavailable." } });
});

test("attachment routes require the existing authenticated session middleware", async (t) => {
  const app = express();
  app.use("/api/v1/organizations/:organizationId", createAttachmentsRouter({
    pool: null, nodeEnv: "test", corsOrigins: ["http://127.0.0.1:3100"], storage: null
  }));
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  const response = await new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1", port: address.port,
      path: "/api/v1/organizations/4c59cc31-cdd8-46cf-9280-709885cda310/attachments/33052c31-21b3-4de5-9f5c-2d12e7a4db21/content"
    }, (result) => { result.resume(); result.on("end", () => resolve(result)); });
    request.on("error", reject);
    request.end();
  });
  assert.equal(response.statusCode, 401);
});

test("unauthenticated project and task uploads never consume shared rate-limit entries", async (t) => {
  const queries = [];
  const app = express();
  app.use("/api/v1/organizations/:organizationId", createAttachmentsRouter({
    pool: { async query(sql) { queries.push(sql); return { rows: [] }; } },
    nodeEnv: "test", corsOrigins: ["http://127.0.0.1:3100"], storage: null
  }));
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  const organizationId = "4c59cc31-cdd8-46cf-9280-709885cda310";

  for (const resourcePath of [
    "/projects/85c80683-b2dd-4bf6-9ce2-bd9e68ae90c3/attachments",
    "/tasks/84dbe291-eaec-42f2-8ca7-1a4e82559132/attachments"
  ]) {
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest({
        hostname: "127.0.0.1", port: address.port,
        method: "POST",
        path: `/api/v1/organizations/${organizationId}${resourcePath}`,
        headers: { Origin: "http://127.0.0.1:3100", "Content-Length": "0" }
      }, (result) => { result.resume(); result.on("end", () => resolve(result)); });
      request.on("error", reject);
      request.end();
    });
    assert.equal(response.statusCode, 401);
  }

  assert.equal(queries.some((sql) => sql.includes("consume_rate_limit")), false);
  assert.equal(queries.length, 0, "requests without a session stop before any database-backed limiter or service query");
});
