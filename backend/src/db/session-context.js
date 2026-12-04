import { withTransaction } from "./transactions.js";

const SESSION_DIGEST_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Establishes transaction-local identity context for code that has already run
 * the session authentication middleware. The database functions independently
 * resolve the actor from this digest and require an active, unexpired session.
 */
export function withAuthenticatedSessionContext(pool, sessionTokenHash, callback) {
  if (typeof sessionTokenHash !== "string" || !SESSION_DIGEST_PATTERN.test(sessionTokenHash)) {
    throw new TypeError("A validated session token digest is required.");
  }
  if (typeof callback !== "function") throw new TypeError("A database callback is required.");

  return withTransaction(pool, async (client) => {
    await client.query(
      "SELECT pg_catalog.set_config('app.current_session_token_hash', $1, true)",
      [sessionTokenHash.toLowerCase()]
    );
    return callback(client);
  });
}
