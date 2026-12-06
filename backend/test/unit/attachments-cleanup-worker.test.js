import test from "node:test";
import assert from "node:assert/strict";
import { processAttachmentCleanupBatch } from "../../src/attachments/cleanup-worker.js";

const rows = [
  { attachment_id: "a1", storage_key: "a".repeat(64), claim_token: "00000000-0000-4000-8000-000000000001", lifecycle_state: "deleted" },
  { attachment_id: "a2", storage_key: "b".repeat(64), claim_token: "00000000-0000-4000-8000-000000000002", lifecycle_state: "failed" }
];

test("cleanup worker uses only claim, complete and retry functions with lease tokens", async () => {
  const queries = [];
  const deleted = [];
  const pool = { async query(sql, params) {
    queries.push({ sql: String(sql), params });
    if (String(sql).includes("claim_attachment_cleanup")) return { rows };
    return { rows: [{ result: true }] };
  } };
  const storage = {
    async delete(key) { deleted.push(key); return true; },
    async deletePending() {},
    async writePending() {}, async openPending() {}, async promotePending() {}, async openReadStream() {}
  };

  const result = await processAttachmentCleanupBatch({ pool, storage, limit: 2, leaseSeconds: 90 });
  assert.deepEqual(result, { claimed: 2, completed: 2, retryScheduled: 0, leaseLost: 0 });
  assert.deepEqual(deleted, rows.map((row) => row.storage_key));
  assert.equal(queries.length, 3);
  assert.match(queries[0].sql, /public\.claim_attachment_cleanup\(\$1,\s*\$2\)/);
  assert.ok(queries.slice(1).every(({ sql }) => /public\.(?:complete_attachment_cleanup|retry_attachment_cleanup)\(/.test(sql)));
  assert.ok(queries.every(({ sql }) => !/\b(?:SELECT|UPDATE|DELETE)\b[\s\S]*\bpublic\.attachments\b/i.test(sql)));
});

test("cleanup worker schedules a retry after storage failure without forwarding details", async () => {
  const queries = [];
  const pool = { async query(sql, params) {
    queries.push({ sql: String(sql), params });
    return String(sql).includes("claim_attachment_cleanup") ? { rows: [rows[0]] } : { rows: [{ result: true }] };
  } };
  const storage = {
    async delete() { const error = new Error("credential and path detail"); error.code = "EACCES"; throw error; },
    async deletePending() {},
    async writePending() {}, async openPending() {}, async promotePending() {}, async openReadStream() {}
  };
  const result = await processAttachmentCleanupBatch({ pool, storage, limit: 1, leaseSeconds: 90 });
  assert.deepEqual(result, { claimed: 1, completed: 0, retryScheduled: 1, leaseLost: 0 });
  const retry = queries.find(({ sql }) => sql.includes("retry_attachment_cleanup"));
  assert.deepEqual(retry.params, [rows[0].attachment_id, rows[0].claim_token, "STORAGE_DELETE_FAILED"]);
  assert.equal(queries.some(({ params }) => params?.some((value) => String(value).includes("credential and path detail"))), false);
});
