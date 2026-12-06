import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import {
  AttachmentInputError, createAttachmentInspector, detectAttachmentMediaType,
  parseAttachmentUploadHeaders
} from "../../src/attachments/validation.js";
import { createLocalFilesystemStorage } from "../../src/attachments/storage/local-filesystem.js";
import { createUnavailableMalwareScanner } from "../../src/attachments/malware-scanner.js";
import { createAttachmentService, parseAttachmentListQuery } from "../../src/attachments/service.js";
import { AttachmentApiError } from "../../src/attachments/errors.js";
import { createAttachmentUploadRateLimiter } from "../../src/attachments/rate-limit.js";

const KEY = "a".repeat(64);
const PDF = Buffer.from("%PDF-1.7\nprivate attachment test\n", "ascii");
const ORG_ID = "4c59cc31-cdd8-46cf-9280-709885cda310";
const PROJECT_ID = "85c80683-b2dd-4bf6-9ce2-bd9e68ae90c3";
const TASK_ID = "84dbe291-eaec-42f2-8ca7-1a4e82559132";
const ATTACHMENT_ID = "33052c31-21b3-4de5-9f5c-2d12e7a4db21";
const ACTOR_ID = "0ef1334e-3afc-446a-bdfb-547631d8d21a";
const AUTH = { sessionTokenHash: "f".repeat(64) };
const UPLOAD_HEADERS = {
  "content-type": "application/octet-stream",
  "x-attachment-filename": "report.pdf",
  "idempotency-key": "upload-1"
};

async function collect(readable) {
  const chunks = [];
  for await (const chunk of readable) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function fakePool({
  role = "owner", assignee = ACTOR_ID, replayed = false, member = true,
  initialState = "pending", attachmentTaskId = null, uploader = ACTOR_ID, failMarkAttachment = false
} = {}) {
  const queries = [];
  const attachment = {
    id: ATTACHMENT_ID, organization_id: ORG_ID, project_id: PROJECT_ID, task_id: attachmentTaskId,
    uploaded_by_user_id: uploader, display_filename: "report.pdf", media_type: "application/pdf",
    byte_size: initialState === "available" ? PDF.length : null, lifecycle_state: initialState, created_at: new Date("2026-12-01T00:00:00Z"),
    updated_at: new Date("2026-12-01T00:00:00Z"), scan_completed_at: null, storage_deleted_at: null
  };
  async function query(sql, params = []) {
    const normalized = String(sql).replace(/\s+/g, " ").trim();
    queries.push({ sql: normalized, params });
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [], rowCount: 0 };
    if (normalized.includes("set_config(")) return { rows: [{}], rowCount: 1 };
    if (normalized.includes("worksphere_auth.is_current_member")) return { rows: [{ is_member: member }], rowCount: 1 };
    if (normalized.includes("membership.role::text AS role")) return { rows: [{ role, actor_id: ACTOR_ID }], rowCount: 1 };
    if (normalized.startsWith("SELECT id, archived_at FROM public.projects")) return { rows: [{ id: PROJECT_ID, archived_at: null }], rowCount: 1 };
    if (normalized.includes("FROM public.tasks AS task")) return { rows: [{ id: TASK_ID, project_id: PROJECT_ID, assignee_user_id: assignee, task_archived_at: null, project_archived_at: null }], rowCount: 1 };
    if (normalized.includes("reserve_attachment_upload")) {
      return { rows: [{ attachment_id: ATTACHMENT_ID, storage_key: KEY, lifecycle_state: initialState, replayed }] };
    }
    if (normalized.includes("mark_attachment_failed")) {
      if (failMarkAttachment) throw new Error("database cleanup detail");
      attachment.lifecycle_state = "failed";
      return { rows: [{ marked: true }] };
    }
    if (normalized.includes("mark_attachment_available")) {
      attachment.lifecycle_state = "available";
      attachment.byte_size = params[1];
      attachment.media_type = params[2];
      attachment.scan_completed_at = new Date("2026-12-01T00:00:01Z");
      return { rows: [{ marked: true }] };
    }
    if (normalized.includes("soft_delete_attachment")) { attachment.lifecycle_state = "deleted"; return { rows: [{ deleted: true }] }; }
    if (normalized.includes("FROM public.attachments")) return { rows: [attachment], rowCount: 1 };
    if (normalized.includes("get_attachment_storage_key")) return { rows: [{ storage_key: KEY }] };
    return { rows: [], rowCount: 0 };
  }
  return {
    queries,
    async connect() { return { query, release() {} }; }
  };
}

test("attachment upload headers require a safe filename, idempotency key and raw stream media type", () => {
  assert.deepEqual(parseAttachmentUploadHeaders({
    "content-type": "application/octet-stream",
    "x-attachment-filename": "Quarterly report.pdf",
    "idempotency-key": "upload-2026-12-01"
  }), {
    displayFilename: "Quarterly report.pdf", idempotencyKey: "upload-2026-12-01", contentLength: null
  });

  for (const headers of [
    { "content-type": "multipart/form-data", "x-attachment-filename": "report.pdf", "idempotency-key": "k" },
    { "content-type": "application/octet-stream", "x-attachment-filename": "../secret", "idempotency-key": "k" },
    { "content-type": "application/octet-stream", "x-attachment-filename": "report.pdf", "idempotency-key": "bad key" },
    { "content-type": "application/octet-stream", "x-attachment-filename": "report.pdf", "idempotency-key": "k", "content-length": "-1" }
  ]) assert.throws(() => parseAttachmentUploadHeaders(headers), AttachmentInputError);
});

test("attachment list pagination rejects coercion, unsupported filters and unsafe offsets", () => {
  assert.deepEqual(parseAttachmentListQuery({ limit: "25", offset: "100" }), { limit: 25, offset: 100 });
  for (const query of [
    { limit: "1e2" }, { limit: ["50"] }, { offset: "-1" }, { offset: "100001" }, { order: "created_at" }
  ]) assert.throws(() => parseAttachmentListQuery(query), AttachmentInputError);
});

test("attachment inspector hashes streamed bytes, counts them and identifies allowed signatures", async () => {
  const inspector = createAttachmentInspector();
  for await (const chunk of Readable.from([PDF.subarray(0, 4), PDF.subarray(4)]).pipe(inspector.transform)) void chunk;
  assert.deepEqual(inspector.getResult(), {
    byteSize: PDF.length,
    sha256: createHash("sha256").update(PDF).digest("hex"),
    mediaType: "application/pdf"
  });

  assert.equal(detectAttachmentMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(detectAttachmentMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(detectAttachmentMediaType(Buffer.from("RIFFxxxxWEBP", "ascii")), "image/webp");
  assert.equal(detectAttachmentMediaType(Buffer.from("not a supported file")), null);
});

test("attachment inspector rejects streamed bytes above its configured limit", async () => {
  const inspector = createAttachmentInspector({ maxBytes: 4 });
  let written = 0;
  for await (const chunk of Readable.from([Buffer.from("12345")]).pipe(inspector.transform)) written += chunk.length;
  assert.equal(written, 4, "bytes beyond the limit are consumed from the request but not persisted");
  assert.throws(() => inspector.getResult(), AttachmentInputError);
});

test("local private storage stages, reads, promotes and deletes only opaque keys", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "worksphere-attachment-unit-"));
  try {
    const storage = createLocalFilesystemStorage({ rootDirectory: root });
    const inspector = createAttachmentInspector();
    await storage.writePending(KEY, Readable.from([PDF]), inspector.transform);
    assert.deepEqual(await collect(await storage.openPending(KEY)), PDF);
    await storage.promotePending(KEY);
    assert.deepEqual(await collect(await storage.openReadStream(KEY)), PDF);
    await storage.delete(KEY);
    await assert.rejects(storage.openReadStream(KEY));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local storage rejects traversal keys and repository-local roots", async () => {
  assert.throws(() => createLocalFilesystemStorage({ rootDirectory: path.resolve("attachments") }), AttachmentInputError);
  const storage = createLocalFilesystemStorage({ rootDirectory: path.join(tmpdir(), "worksphere-attachment-opaque-test") });
  await assert.rejects(storage.delete("../secret"), AttachmentInputError);
});

test("storage collision failures never remove a pre-existing object", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "worksphere-attachment-collision-"));
  try {
    const storage = createLocalFilesystemStorage({ rootDirectory: root });
    await writeFile(path.join(root, `${KEY}.pending`), "pre-existing pending", { flag: "wx" });
    const inspector = createAttachmentInspector();
    await assert.rejects(storage.writePending(KEY, Readable.from([PDF]), inspector.transform));
    assert.equal((await readFile(path.join(root, `${KEY}.pending`), "utf8")), "pre-existing pending");
    await writeFile(path.join(root, KEY), "pre-existing final", { flag: "wx" });
    await assert.rejects(storage.promotePending(KEY));
    assert.equal((await readFile(path.join(root, KEY), "utf8")), "pre-existing final");
    await storage.deletePending(KEY);
    assert.equal((await readFile(path.join(root, KEY), "utf8")), "pre-existing final");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unconfigured malware scanning returns an unavailable result and never attests clean", async () => {
  const scanner = createUnavailableMalwareScanner();
  assert.equal(scanner.isAvailable(), false);
  assert.deepEqual(await scanner.scan(Readable.from([PDF])), { status: "unavailable" });
});

test("service refuses a member project-level upload before reserving storage", async () => {
  const pool = fakePool({ role: "member" });
  const storage = { async delete() {}, async deletePending() {}, async writePending() {}, async openPending() {}, async promotePending() {}, async openReadStream() {} };
  const service = createAttachmentService({ pool, storage, scanner: createUnavailableMalwareScanner() });
  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error instanceof AttachmentApiError && error.status === 403);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("reserve_attachment_upload")), false);
});

test("service returns a non-disclosing not-found for an organization without verified membership", async () => {
  const pool = fakePool({ member: false });
  const service = createAttachmentService({ pool, storage: null, scanner: createUnavailableMalwareScanner() });
  await assert.rejects(service.listForProject(AUTH, ORG_ID, PROJECT_ID, {}),
    (error) => error.status === 404 && error.code === "NOT_FOUND");
  assert.equal(pool.queries.some(({ sql }) => sql.includes("FROM public.projects")), false);
});

test("service fails closed when scanning is unconfigured and records a failed reservation", async () => {
  const pool = fakePool();
  const deleted = [];
  const storage = {
    async delete(key) { deleted.push(key); },
    async deletePending(key) { deleted.push(key); },
    async writePending() { assert.fail("must not write without a scanner"); },
    async openPending() {}, async promotePending() {}, async openReadStream() {}
  };
  const service = createAttachmentService({ pool, storage, scanner: createUnavailableMalwareScanner() });
  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error.code === "SCANNER_UNAVAILABLE" && error.status === 503);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_failed")), true);
  assert.deepEqual(deleted, [], "no storage object exists when scanning is absent before streaming");
  const reserveQuery = pool.queries.find(({ sql }) => sql.includes("reserve_attachment_upload"));
  assert.equal(reserveQuery.params.includes(ACTOR_ID), false);
});

test("service streams, signature-checks, scans, promotes and commits available metadata", async () => {
  const pool = fakePool();
  let saved = Buffer.alloc(0);
  let promoted = false;
  const storage = {
    async writePending(_key, readable, transform) { saved = await collect(readable.pipe(transform)); },
    async openPending() { return Readable.from([saved]); },
    async promotePending() { promoted = true; },
    async openReadStream() { return Readable.from([saved]); },
    async deletePending() {},
    async delete() {}
  };
  let scanInvoked = false;
  const scanner = { isAvailable: () => true, async scan(stream) { scanInvoked = true; await collect(stream); return { status: "clean" }; } };
  const service = createAttachmentService({ pool, storage, scanner });
  const result = await service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF]));
  assert.equal(scanInvoked, true);
  assert.equal(promoted, true);
  assert.deepEqual(saved, PDF);
  assert.equal(result.attachment.state, "available");
  const markQuery = pool.queries.find(({ sql }) => sql.includes("mark_attachment_available"));
  assert.equal(markQuery.params[1], PDF.length);
  assert.equal(markQuery.params[2], "application/pdf");
  assert.equal(markQuery.params[3].toString("hex"), createHash("sha256").update(PDF).digest("hex"));
  assert.equal(markQuery.params[4], true);
});

test("scanner timeout aborts and quarantines an unresponsive scanner instance", { timeout: 1000 }, async () => {
  const pool = fakePool();
  let pendingDeleted = false;
  let scanSignal;
  let scanStream;
  let scanCalls = 0;
  const storage = {
    async writePending(_key, readable, transform) { await collect(readable.pipe(transform)); },
    async openPending() {
      scanStream = new Readable({ read() {} });
      return scanStream;
    },
    async promotePending() { assert.fail("a timed-out scan must not promote the object"); },
    async openReadStream() {},
    async deletePending() { pendingDeleted = true; },
    async delete() {}
  };
  const scanner = {
    isAvailable: () => true,
    scan(_stream, { signal }) {
      scanCalls++;
      scanSignal = signal;
      return new Promise(() => {});
    }
  };
  const service = createAttachmentService({ pool, storage, scanner, scanTimeoutMs: 10 });

  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error.code === "SCANNER_UNAVAILABLE" && error.status === 503);

  assert.equal(scanSignal.aborted, true);
  assert.equal(scanStream.destroyed, true);
  assert.equal(pendingDeleted, true);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_failed")), true);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_available")), false);

  const reservationCount = pool.queries.filter(({ sql }) => sql.includes("reserve_attachment_upload")).length;
  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID,
    { ...UPLOAD_HEADERS, "idempotency-key": "upload-after-scanner-timeout" }, Readable.from([PDF])),
  (error) => error.code === "SCANNER_UNAVAILABLE" && error.status === 503);
  assert.equal(scanCalls, 1, "a scanner that ignored abort is not invoked again");
  assert.equal(pool.queries.filter(({ sql }) => sql.includes("reserve_attachment_upload")).length, reservationCount,
    "a quarantined scanner prevents subsequent upload work before reservation");
});

test("scanner rejection produces a safe unavailable result and performs cleanup", async () => {
  const pool = fakePool();
  let pendingDeleted = false;
  const safeLogs = [];
  const storage = {
    async writePending(_key, readable, transform) { await collect(readable.pipe(transform)); },
    async openPending() { return Readable.from([PDF]); },
    async promotePending() { assert.fail("a rejected scan must not promote the object"); },
    async openReadStream() {},
    async deletePending() { pendingDeleted = true; },
    async delete() {}
  };
  const scanner = { isAvailable: () => true, async scan() { throw new Error("scanner credential detail"); } };
  const service = createAttachmentService({ pool, storage, scanner, logger: { info(record) { safeLogs.push(record); } } });

  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error.code === "SCANNER_UNAVAILABLE" && error.status === 503);

  assert.equal(pendingDeleted, true);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_failed")), true);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_available")), false);
  assert.equal(JSON.stringify(safeLogs).includes("scanner credential detail"), false);
});

test("infected scan is rejected and never marks the attachment available", async () => {
  const pool = fakePool();
  let pendingDeleted = false;
  const storage = {
    async writePending(_key, readable, transform) { await collect(readable.pipe(transform)); },
    async openPending() { return Readable.from([PDF]); },
    async promotePending() { assert.fail("infected content must not be promoted"); },
    async openReadStream() {},
    async deletePending() { pendingDeleted = true; },
    async delete() {}
  };
  const scanner = { isAvailable: () => true, async scan() { return { status: "infected" }; } };
  const service = createAttachmentService({ pool, storage, scanner });

  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error.code === "ATTACHMENT_REJECTED" && error.status === 422);

  assert.equal(pendingDeleted, true);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_failed")), true);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_available")), false);
});

test("scanner cleanup failures are observable without exposing internal details", async () => {
  const pool = fakePool({ failMarkAttachment: true });
  const safeLogs = [];
  const storage = {
    async writePending(_key, readable, transform) { await collect(readable.pipe(transform)); },
    async openPending() { return Readable.from([PDF]); },
    async promotePending() { assert.fail("a scan failure must not promote the object"); },
    async openReadStream() {},
    async deletePending() { throw new Error("private filesystem path"); },
    async delete() {}
  };
  const scanner = { isAvailable: () => true, async scan() { return { status: "infected" }; } };
  const service = createAttachmentService({ pool, storage, scanner, logger: { info(record) { safeLogs.push(record); } } });

  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error.code === "ATTACHMENT_REJECTED" && error.status === 422);

  assert.ok(safeLogs.some(({ event }) => event === "reservation_cleanup"));
  assert.ok(safeLogs.some(({ event }) => event === "storage_cleanup"));
  assert.doesNotMatch(JSON.stringify(safeLogs), /database cleanup detail|private filesystem path/);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_available")), false);
});

test("unsupported file signatures are rejected, removed from storage and never marked available", async () => {
  const pool = fakePool();
  const deleted = [];
  const storage = {
    async writePending(_key, readable, transform) { await collect(readable.pipe(transform)); },
    async openPending() { return Readable.from([Buffer.from("plain text")]); },
    async promotePending() { assert.fail("unsupported content must not be promoted"); },
    async openReadStream() {}, async deletePending(key) { deleted.push(key); }, async delete() {}
  };
  const scanner = { isAvailable: () => true, async scan() { assert.fail("unsupported content must not reach scanner"); } };
  const service = createAttachmentService({ pool, storage, scanner });
  await assert.rejects(service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([Buffer.from("plain text")])),
    (error) => error.status === 415 && error.code === "UNSUPPORTED_MEDIA_TYPE");
  const failed = pool.queries.find(({ sql }) => sql.includes("mark_attachment_failed"));
  assert.equal(failed.params[1], true);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_available")), false);
  assert.deepEqual(deleted, [KEY]);
});

test("idempotent replay returns existing metadata without rewriting stored bytes", async () => {
  const pool = fakePool({ replayed: true, initialState: "available" });
  const storage = {
    async delete() {},
    async deletePending() {},
    async writePending() { assert.fail("replay must not overwrite the original object"); },
    async openPending() {}, async promotePending() {}, async openReadStream() {}
  };
  const service = createAttachmentService({ pool, storage, scanner: createUnavailableMalwareScanner() });
  const result = await service.uploadProject(AUTH, ORG_ID, PROJECT_ID, UPLOAD_HEADERS, Readable.from([PDF]));
  assert.equal(result.replayed, true);
  assert.equal(result.attachment.state, "available");
  assert.equal(pool.queries.some(({ sql }) => sql.includes("mark_attachment_available")), false);
});

test("task uploads resolve project identity from the tenant-scoped task and enforce member assignment", async () => {
  const pool = fakePool({ role: "member", assignee: "660ef449-47b7-46f4-bb0e-c8b110ae62e6" });
  const service = createAttachmentService({ pool, storage: null, scanner: createUnavailableMalwareScanner() });
  await assert.rejects(service.uploadTask(AUTH, ORG_ID, TASK_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error.status === 403);
  assert.equal(pool.queries.some(({ sql }) => sql.includes("reserve_attachment_upload")), false);
});

test("an assigned member task upload uses the task's database-derived project relationship", async () => {
  const pool = fakePool({ role: "member", assignee: ACTOR_ID });
  const storage = {
    async delete() {}, async deletePending() {}, async writePending() {},
    async openPending() {}, async promotePending() {}, async openReadStream() {}
  };
  const service = createAttachmentService({ pool, storage, scanner: createUnavailableMalwareScanner() });
  await assert.rejects(service.uploadTask(AUTH, ORG_ID, TASK_ID, UPLOAD_HEADERS, Readable.from([PDF])),
    (error) => error.code === "SCANNER_UNAVAILABLE");
  const taskQuery = pool.queries.find(({ sql }) => sql.includes("FROM public.tasks AS task"));
  const reserveQuery = pool.queries.find(({ sql }) => sql.includes("reserve_attachment_upload"));
  assert.equal(taskQuery.params[1], TASK_ID);
  assert.deepEqual(reserveQuery.params.slice(0, 3), [ORG_ID, PROJECT_ID, TASK_ID]);
});

test("member deletion requires ownership and current task assignment", async () => {
  const allowedPool = fakePool({ role: "member", attachmentTaskId: TASK_ID, uploader: ACTOR_ID, assignee: ACTOR_ID, initialState: "available" });
  const service = createAttachmentService({ pool: allowedPool, storage: null, scanner: createUnavailableMalwareScanner() });
  const deleted = await service.deleteAttachment(AUTH, ORG_ID, ATTACHMENT_ID);
  assert.deepEqual(deleted, { id: ATTACHMENT_ID, state: "deleted" });
  assert.equal(allowedPool.queries.some(({ sql }) => sql.includes("soft_delete_attachment")), true);

  const deniedPool = fakePool({
    role: "member", attachmentTaskId: TASK_ID,
    uploader: "660ef449-47b7-46f4-bb0e-c8b110ae62e6", assignee: ACTOR_ID, initialState: "available"
  });
  const deniedService = createAttachmentService({ pool: deniedPool, storage: null, scanner: createUnavailableMalwareScanner() });
  await assert.rejects(deniedService.deleteAttachment(AUTH, ORG_ID, ATTACHMENT_ID), (error) => error.status === 403);
  assert.equal(deniedPool.queries.some(({ sql }) => sql.includes("soft_delete_attachment")), false);
});

function rateLimitResponse() {
  return {
    statusCode: 200, headers: {}, body: null,
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { this.headers[name] = value; },
    json(body) { this.body = body; }
  };
}

async function runRateLimitAttempt(limiter, userId) {
  if (arguments.length === 1) userId = ACTOR_ID;
  const response = rateLimitResponse();
  let nextCalled = false;
  let resumed = false;
  const request = { resume() { resumed = true; } };
  if (userId !== undefined) request.auth = { userId };
  await limiter(request, response, () => { nextCalled = true; });
  return { response, nextCalled, resumed };
}

test("attachment upload limiter uses the shared PostgreSQL function and sends only a user digest", async () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const calls = [];
  const limiter = createAttachmentUploadRateLimiter({
    now: () => now,
    pool: { async query(sql, parameters) {
      calls.push({ sql, parameters });
      return { rows: [{ allowed: true, request_count: 1, resets_at: new Date(now.getTime() + 3_600_000) }] };
    } }
  });

  const outcome = await runRateLimitAttempt(limiter);

  assert.equal(outcome.nextCalled, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /worksphere_rate_limit\.consume_rate_limit/);
  assert.equal(calls[0].parameters[1], 3600);
  assert.equal(calls[0].parameters[2], 10);
  assert.deepEqual(calls[0].parameters[0], createHash("sha256")
    .update("worksphere:attachment-upload:v1\0")
    .update(ACTOR_ID)
    .digest());
  assert.equal(calls[0].parameters.some((value) => value === ACTOR_ID), false);
});

test("shared attachment limiter returns a bounded Retry-After when the database denies a request", async () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const limiter = createAttachmentUploadRateLimiter({
    now: () => now,
    pool: { async query() { return { rows: [{ allowed: false, request_count: 11, resets_at: new Date(now.getTime() + 12_500) }] }; } }
  });

  const outcome = await runRateLimitAttempt(limiter);

  assert.equal(outcome.response.statusCode, 429);
  assert.equal(outcome.response.headers["Retry-After"], "13");
  assert.equal(outcome.response.body.error.code, "TOO_MANY_REQUESTS");
  assert.equal(outcome.nextCalled, false);
  assert.equal(outcome.resumed, true);
});

test("attachment Retry-After cannot exceed the configured upload window", async () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const limiter = createAttachmentUploadRateLimiter({
    now: () => now,
    pool: { async query() { return { rows: [{ allowed: false, request_count: 11,
      resets_at: new Date(now.getTime() + 48 * 60 * 60 * 1000) }] }; } }
  });
  const outcome = await runRateLimitAttempt(limiter);
  assert.equal(outcome.response.statusCode, 429);
  assert.equal(outcome.response.headers["Retry-After"], "3600");
});

test("shared attachment limiter fails closed without leaking database errors", async () => {
  const limiter = createAttachmentUploadRateLimiter({
    pool: { async query() { throw new Error("password=must-never-escape"); } }
  });

  const outcome = await runRateLimitAttempt(limiter);

  assert.equal(outcome.response.statusCode, 503);
  assert.equal(outcome.response.body.error.code, "RATE_LIMIT_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(outcome.response.body), /password|must-never-escape/);
  assert.equal(outcome.nextCalled, false);
  assert.equal(outcome.resumed, true);
});

test("missing or invalid authenticated user identity is rejected before the database call", async () => {
  let calls = 0;
  const limiter = createAttachmentUploadRateLimiter({ pool: { async query() { calls++; return { rows: [] }; } } });
  const missing = await runRateLimitAttempt(limiter, undefined);
  const malformed = await runRateLimitAttempt(limiter, "not-a-user-id");

  assert.equal(missing.response.statusCode, 401);
  assert.equal(malformed.response.statusCode, 401);
  assert.equal(missing.response.body.error.code, "UNAUTHENTICATED");
  assert.equal(calls, 0);
});

test("production has no implicit process-local limiter fallback", async () => {
  const outcome = await runRateLimitAttempt(createAttachmentUploadRateLimiter());
  assert.equal(outcome.response.statusCode, 503);
  assert.equal(outcome.response.body.error.code, "RATE_LIMIT_UNAVAILABLE");
  assert.equal(outcome.nextCalled, false);
});

test("malformed shared limiter results fail closed", async () => {
  const limiter = createAttachmentUploadRateLimiter({ pool: { async query() { return { rows: [] }; } } });
  const outcome = await runRateLimitAttempt(limiter);
  assert.equal(outcome.response.statusCode, 503);
  assert.equal(outcome.response.body.error.code, "RATE_LIMIT_UNAVAILABLE");
  assert.equal(outcome.nextCalled, false);
});

test("concurrent uploads each delegate to the atomic shared limiter function", async () => {
  const calls = [];
  const limiter = createAttachmentUploadRateLimiter({
    pool: { async query(sql, parameters) {
      calls.push({ sql, parameters });
      await Promise.resolve();
      return { rows: [{ allowed: true, request_count: 1, resets_at: new Date(Date.now() + 60_000) }] };
    } }
  });

  const outcomes = await Promise.all([runRateLimitAttempt(limiter), runRateLimitAttempt(limiter)]);

  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ sql }) => sql.includes("consume_rate_limit")));
  assert.ok(outcomes.every(({ nextCalled }) => nextCalled));
});

test("a stalled shared limiter query times out and pending query work stays bounded", { timeout: 1000 }, async () => {
  let calls = 0;
  let resolveFirstQuery;
  const pool = {
    query() {
      calls++;
      if (calls === 1) return new Promise((resolve) => { resolveFirstQuery = resolve; });
      return Promise.resolve({ rows: [{ allowed: true, request_count: 1, resets_at: new Date(Date.now() + 60_000) }] });
    }
  };
  const limiter = createAttachmentUploadRateLimiter({ pool, queryTimeoutMs: 10, maxPendingQueries: 1 });

  const timedOut = await runRateLimitAttempt(limiter);
  const bounded = await runRateLimitAttempt(limiter);
  assert.equal(timedOut.response.statusCode, 503);
  assert.equal(bounded.response.statusCode, 503);
  assert.equal(calls, 1, "a pending query retains the only limiter permit after the HTTP deadline");

  resolveFirstQuery({ rows: [{ allowed: true, request_count: 1, resets_at: new Date(Date.now() + 60_000) }] });
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = await runRateLimitAttempt(limiter);
  assert.equal(recovered.nextCalled, true);
  assert.equal(calls, 2);
});
