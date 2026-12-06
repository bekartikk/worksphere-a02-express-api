import { assertAttachmentStorage } from "./storage/interface.js";

const FAILURE_CODE = "STORAGE_DELETE_FAILED";

function assertBounds(limit, leaseSeconds) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isInteger(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 3600) {
    throw new RangeError("Attachment cleanup bounds are invalid.");
  }
}

/** Runs one batch using only the migration's narrow worker functions. */
export async function processAttachmentCleanupBatch({ pool, storage, limit = 25, leaseSeconds = 300, logger } = {}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A worker database pool is required.");
  const storageProvider = assertAttachmentStorage(storage);
  assertBounds(limit, leaseSeconds);

  let claimed;
  try {
    const result = await pool.query("SELECT * FROM public.claim_attachment_cleanup($1, $2)", [limit, leaseSeconds]);
    claimed = result.rows ?? [];
  } catch {
    throw new Error("Attachment cleanup claim is temporarily unavailable.");
  }

  const summary = { claimed: claimed.length, completed: 0, retryScheduled: 0, leaseLost: 0 };
  for (const item of claimed) {
    let deleted = false;
    try {
      deleted = await storageProvider.delete(item.storage_key) === true;
    } catch {
      deleted = false;
    }

    if (deleted) {
      try {
        const result = await pool.query(
          "SELECT public.complete_attachment_cleanup($1, $2) AS result",
          [item.attachment_id, item.claim_token]
        );
        if (result.rows[0]?.result === true) summary.completed += 1;
        else summary.leaseLost += 1;
        continue;
      } catch {
        // Deletion is idempotent; ask for a delayed retry if completion is uncertain.
      }
    }

    try {
      const result = await pool.query(
        "SELECT public.retry_attachment_cleanup($1, $2, $3) AS result",
        [item.attachment_id, item.claim_token, FAILURE_CODE]
      );
      if (result.rows[0]?.result === true) summary.retryScheduled += 1;
      else summary.leaseLost += 1;
    } catch {
      // The lease expires automatically; the next worker repeats the idempotent delete.
      throw new Error("Attachment cleanup retry could not be recorded.");
    }
  }
  try { logger?.info?.({ component: "attachments", event: "cleanup_batch", ...summary }); }
  catch { /* logging does not change cleanup state */ }
  return summary;
}
