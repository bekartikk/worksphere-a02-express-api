import { createHash } from "node:crypto";
import { normalizeUuid, sanitizeIntegrationRecord } from "./security.js";

function mapRowToSanitizedRecord(row) {
  return sanitizeIntegrationRecord({
    id: row.id,
    organizationId: row.organization_id,
    provider: row.provider,
    name: row.name,
    status: row.status,
    targetUrl: row.target_url ?? null,
    events: Array.isArray(row.events) ? row.events : [],
    hasSigningSecret: true,
    secretFingerprint: row.secret_fingerprint,
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  });
}

/**
 * Persistent tenant integration repository backed by PostgreSQL 17 migration 0011.
 * Ordinary list/register/revoke methods NEVER select or return encrypted_signing_secret.
 */
export class PostgresIntegrationStore {
  constructor({ pool, secretCipher } = {}) {
    if (!pool) throw new TypeError("pool is required for PostgresIntegrationStore.");
    if (!secretCipher) throw new TypeError("secretCipher is required for PostgresIntegrationStore.");
    this._pool = pool;
    this._cipher = secretCipher;
  }

  async listByOrganization(organizationId, { client } = {}) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const executor = client ?? this._pool;
    const result = await executor.query(
      `SELECT id, organization_id, provider, name, status, target_url, events,
              secret_fingerprint, created_by_user_id, created_at
       FROM public.tenant_integrations
       WHERE organization_id = $1 AND revoked_at IS NULL
       ORDER BY created_at DESC`,
      [orgId]
    );
    return result.rows.map(mapRowToSanitizedRecord);
  }

  async register({
    organizationId,
    provider,
    name,
    targetUrl,
    events,
    signingSecret,
    createdByUserId
  }, { client } = {}) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const actorId = normalizeUuid(createdByUserId, "createdByUserId");
    const executor = client ?? this._pool;
    const secretFingerprint = createHash("sha256").update(signingSecret, "utf8").digest("hex").slice(0, 12);
    const { keyId, envelope } = this._cipher.encrypt({
      plaintextSecret: signingSecret,
      organizationId: orgId,
      provider
    });

    const result = await executor.query(
      `INSERT INTO public.tenant_integrations (
         organization_id, provider, name, status, target_url, events,
         encrypted_signing_secret, encryption_key_id, secret_fingerprint, created_by_user_id
       )
       VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $8, $9)
       RETURNING id, organization_id, provider, name, status, target_url, events,
                 secret_fingerprint, created_by_user_id, created_at`,
      [orgId, provider, name, targetUrl ?? null, [...events], envelope, keyId, secretFingerprint, actorId]
    );
    return mapRowToSanitizedRecord(result.rows[0]);
  }

  async getForDelivery(organizationId, integrationId, { client } = {}) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const id = normalizeUuid(integrationId, "integrationId");
    const executor = client ?? this._pool;
    const result = await executor.query(
      "SELECT * FROM worksphere_auth.load_tenant_webhook_delivery_secret($1, $2)",
      [orgId, id]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      organizationId: row.organization_id,
      provider: row.provider,
      status: row.status,
      targetUrl: row.target_url,
      signingSecret: this._cipher.decrypt({
        envelope: Buffer.from(row.encrypted_signing_secret),
        keyId: row.encryption_key_id,
        organizationId: row.organization_id,
        provider: row.provider
      })
    };
  }

  async findInboundProviderSecret(organizationId, provider, { integrationId = null } = {}) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const targetIntegrationId = integrationId !== null && integrationId !== undefined
      ? normalizeUuid(integrationId, "integrationId")
      : null;
    const result = await this._pool.query(
      "SELECT * FROM worksphere_auth.load_inbound_webhook_verification_secret($1, $2, $3)",
      [orgId, provider, targetIntegrationId]
    );
    const row = result.rows[0];
    if (!row) return null;
    if (row.ambiguous === true) {
      return Object.freeze({ ambiguous: true });
    }
    return {
      id: row.id,
      organizationId: row.organization_id,
      provider: row.provider,
      ambiguous: false,
      signingSecret: this._cipher.decrypt({
        envelope: Buffer.from(row.encrypted_signing_secret),
        keyId: row.encryption_key_id,
        organizationId: row.organization_id,
        provider: row.provider
      })
    };
  }

  async revoke(organizationId, integrationId, { client } = {}) {
    const orgId = normalizeUuid(organizationId, "organizationId");
    const id = normalizeUuid(integrationId, "integrationId");
    const executor = client ?? this._pool;
    const result = await executor.query(
      `UPDATE public.tenant_integrations
       SET status = 'disabled',
           updated_at = pg_catalog.statement_timestamp(),
           revoked_at = COALESCE(revoked_at, pg_catalog.statement_timestamp())
       WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [id, orgId]
    );
    return result.rowCount > 0;
  }
}

/**
 * Authoritative PostgreSQL multi-instance webhook replay guard (migration 0011).
 * Uses atomic PRIMARY KEY (provider, organization_id, integration_id, delivery_id)
 * deduplication with per-entry TTL cleanup.
 *
 * Limitations: Every inbound webhook incurs a PostgreSQL write; when Redis 7+
 * is provisioned, Redis SET NX EX can front-load or replace this ledger for
 * higher burst throughput.
 */
export const DEFAULT_REPLAY_TTL_SECONDS = 300;
export const GITHUB_MIN_REPLAY_TTL_SECONDS = 86_400;
export const MAX_REPLAY_TTL_SECONDS = 604_800;

export class PostgresWebhookReplayStore {
  constructor({ pool, ttlSeconds = DEFAULT_REPLAY_TTL_SECONDS } = {}) {
    if (!pool) throw new TypeError("pool is required for PostgresWebhookReplayStore.");
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_REPLAY_TTL_SECONDS) {
      throw new RangeError(`ttlSeconds must be an integer between 1 and ${MAX_REPLAY_TTL_SECONDS}.`);
    }
    this._pool = pool;
    this._ttlSeconds = ttlSeconds;
  }

  async recordOnce({ provider, organizationId, integrationId, deliveryId }) {
    if (typeof deliveryId !== "string" || !deliveryId.trim() || deliveryId.length > 255) {
      return { accepted: false, reason: "INVALID_DELIVERY_ID" };
    }
    const orgId = normalizeUuid(organizationId, "organizationId");
    const intId = normalizeUuid(integrationId, "integrationId");
    const effectiveTtlSeconds = provider === "github"
      ? Math.max(this._ttlSeconds, GITHUB_MIN_REPLAY_TTL_SECONDS)
      : this._ttlSeconds;
    const result = await this._pool.query(
      "SELECT * FROM worksphere_auth.record_webhook_replay_delivery($1, $2, $3, $4, $5)",
      [provider, orgId, intId, deliveryId.trim(), effectiveTtlSeconds]
    );
    const row = result.rows[0];
    return {
      accepted: Boolean(row?.accepted),
      reason: row?.reason ?? "DUPLICATE_DELIVERY"
    };
  }
}
