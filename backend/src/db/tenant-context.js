import { withTransaction } from "./transactions.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TenantAccessError extends Error {
  constructor() {
    super("User is not a member of the requested organization.");
    this.name = "TenantAccessError";
    this.code = "TENANT_ACCESS_DENIED";
  }
}

export async function withTenantContext(pool, { sessionTokenHash, organizationId }, callback) {
  if (!/^[0-9a-f]{64}$/i.test(sessionTokenHash ?? "") || !UUID_PATTERN.test(organizationId ?? "")) {
    throw new TypeError("A validated session digest and organization UUID are required.");
  }

  return withTransaction(pool, async (client) => {
    await client.query(
      "SELECT set_config('app.current_session_token_hash', $1, true)",
      [sessionTokenHash.toLowerCase()]
    );

    const membership = await client.query(
      "SELECT worksphere_auth.is_current_member($1) AS is_member",
      [organizationId]
    );
    if (membership.rows[0]?.is_member !== true) throw new TenantAccessError();

    await client.query(
      "SELECT set_config('app.current_organization_id', $1, true)",
      [organizationId]
    );
    return callback(client);
  });
}
