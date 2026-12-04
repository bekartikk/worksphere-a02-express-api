export async function runClientTransaction(client, callback, discard = () => {}) {
  try {
    await client.query("BEGIN");
  } catch (error) {
    discard(error);
    throw error;
  }

  let result;
  try {
    result = await callback(client);
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (rollbackError) { discard(rollbackError); }
    throw error;
  }

  try {
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // A failed COMMIT has an unknown outcome. Never return this client to the pool.
    discard(error);
    try { await client.query("ROLLBACK"); } catch { /* connection is already marked for discard */ }
    throw error;
  }
}

export async function withTransaction(pool, callback) {
  const client = await pool.connect();
  let releaseError;
  try {
    return await runClientTransaction(client, callback, (error) => {
      releaseError = new Error(`Transaction state is uncertain; discard the database connection: ${error?.message ?? "unknown error"}`);
    });
  } finally {
    client.release(releaseError);
  }
}
