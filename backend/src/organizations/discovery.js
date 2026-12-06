import { withAuthenticatedSessionContext } from "../db/session-context.js";
import { OrganizationApiError, OrganizationConflictError, OrganizationUnavailableError } from "./errors.js";
import { OrganizationMemberInputError, parseOrganizationCreateInput } from "./members-validation.js";
import { insertOrganization } from "./repository.js";

export class OrganizationDiscoveryUnavailableError extends Error {
  constructor() {
    super("Organization discovery is temporarily unavailable.");
    this.name = "OrganizationDiscoveryUnavailableError";
  }
}

function toOrganizationSummary(row) {
  const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
  if (!Number.isFinite(createdAt.getTime())) throw new TypeError("Invalid organization timestamp.");
  return {
    id: row.organization_id,
    name: row.organization_name ?? row.name,
    slug: row.organization_slug ?? row.slug,
    role: row.membership_role ?? row.role,
    createdAt: createdAt.toISOString()
  };
}

/** The actor is resolved in PostgreSQL from the validated session context. */
export async function discoverOrganizations(pool, sessionTokenHash) {
  try {
    return await withAuthenticatedSessionContext(pool, sessionTokenHash, async (client) => {
      const result = await client.query(`
        SELECT organization_id, organization_name, organization_slug, membership_role, created_at
        FROM worksphere_auth.list_current_organizations()
      `);
      return result.rows.map(toOrganizationSummary);
    });
  } catch {
    // Do not attach or expose the database/connection error.
    throw new OrganizationDiscoveryUnavailableError();
  }
}

export async function createOrganization(pool, sessionTokenHash, input) {
  const parsed = parseOrganizationCreateInput(input);
  try {
    return await withAuthenticatedSessionContext(pool, sessionTokenHash, async (client) => {
      const result = await insertOrganization(client, parsed);
      const row = result.rows[0];
      if (!row || row.outcome === "unauthenticated") throw new OrganizationUnavailableError();
      if (row.outcome === "invalid_input") throw new OrganizationMemberInputError();
      if (row.outcome === "slug_conflict") {
        throw new OrganizationConflictError("An organization with that slug already exists.");
      }
      if (row.outcome !== "created") throw new OrganizationUnavailableError();
      return toOrganizationSummary(row);
    });
  } catch (error) {
    if (error instanceof OrganizationApiError || error instanceof OrganizationMemberInputError) throw error;
    if (error?.code === "23505") {
      throw new OrganizationConflictError("An organization with that slug already exists.");
    }
    throw new OrganizationUnavailableError();
  }
}
