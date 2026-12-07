import {
  ANALYTICS_ALLOWED_ROLES,
  ANALYTICS_AUDIENCE,
  ANALYTICS_ISSUER,
  AnalyticsSigningConfigError,
  decodeAnalyticsSigningKey,
  signAnalyticsServiceContext
} from "./signing.js";

const ALLOWED_REPORT_TYPES = new Set(["overview", "projects", "workloads", "throughput"]);
const ALLOWED_QUERY_KEYS = new Set(["start_date", "end_date", "as_of_date", "organization_id"]);
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_ROLE_SET = new Set(ANALYTICS_ALLOWED_ROLES);

export class AnalyticsGatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "AnalyticsGatewayError";
    this.status = status;
    this.code = code;
  }
}

export function validateAnalyticsServiceOrigin(value, nodeEnv) {
  if (!value) return null;
  let origin;
  try {
    origin = new URL(value);
  } catch {
    throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is unavailable.");
  }
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== value ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is unavailable.");
  }
  if (nodeEnv === "production" && origin.protocol !== "https:") {
    throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is unavailable.");
  }
  if (nodeEnv === "development" && origin.protocol === "http:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) {
    throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is unavailable.");
  }
  return origin.origin;
}

function validateCalendarDate(value) {
  if (typeof value !== "string" || !DATE_ONLY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function sanitizeAnalyticsQuery(query, verifiedOrganizationId) {
  if (query === undefined || query === null) return new URLSearchParams();
  if (typeof query !== "object" || Array.isArray(query)) {
    throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "Analytics query parameters are invalid.");
  }

  for (const key of Object.keys(query)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "Analytics query parameters are invalid.");
    }
  }

  if (query.organization_id !== undefined) {
    const supplied = typeof query.organization_id === "string" ? query.organization_id.trim().toLowerCase() : "";
    if (!UUID_PATTERN.test(supplied)) {
      throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "Analytics organization identifier is invalid.");
    }
    if (supplied !== verifiedOrganizationId) {
      throw new AnalyticsGatewayError(403, "CROSS_TENANT_FORBIDDEN", "Cross-tenant access is forbidden.");
    }
  }

  const params = new URLSearchParams();
  for (const key of ["start_date", "end_date", "as_of_date"]) {
    if (query[key] === undefined) continue;
    if (!validateCalendarDate(query[key])) {
      throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "Analytics date parameters are invalid.");
    }
    params.set(key, query[key]);
  }
  if (params.has("start_date") !== params.has("end_date")) {
    throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "start_date and end_date must both be provided together.");
  }
  if (params.has("start_date") && params.get("start_date") > params.get("end_date")) {
    throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "start_date must be on or before end_date.");
  }
  return params;
}

export function createAnalyticsServiceClient({
  origin,
  nodeEnv = "test",
  keyId,
  signingKey,
  issuer = ANALYTICS_ISSUER,
  audience = ANALYTICS_AUDIENCE,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000)
} = {}) {
  const safeTimeout = Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 30_000 ? timeoutMs : 5000;

  return {
    async fetchReport({
      reportType,
      actorUserId,
      sessionTokenHash,
      organizationId,
      role,
      query = {},
      headerOrganizationId,
      headerSessionTokenHash
    }) {
      if (!ALLOWED_REPORT_TYPES.has(reportType)) {
        throw new AnalyticsGatewayError(404, "NOT_FOUND", "Analytics endpoint not found.");
      }
      if (!ALLOWED_ROLE_SET.has(role)) {
        throw new AnalyticsGatewayError(403, "ANALYTICS_FORBIDDEN", "Insufficient role permissions for organization analytics.");
      }
      if (headerSessionTokenHash !== undefined && headerSessionTokenHash !== null) {
        throw new AnalyticsGatewayError(403, "SESSION_CONTEXT_OVERRIDE_FORBIDDEN", "Client-supplied session context is forbidden.");
      }
      const canonicalOrg = typeof organizationId === "string" ? organizationId.trim().toLowerCase() : "";
      if (!UUID_PATTERN.test(canonicalOrg)) {
        throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "Organization identifier is invalid.");
      }
      const canonicalSessionHash = typeof sessionTokenHash === "string" ? sessionTokenHash.trim().toLowerCase() : "";
      if (!/^[0-9a-f]{64}$/.test(canonicalSessionHash)) {
        throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Verified session context is unavailable.");
      }

      if (headerOrganizationId !== undefined && headerOrganizationId !== null) {
        const headerOrg = typeof headerOrganizationId === "string" ? headerOrganizationId.trim().toLowerCase() : "";
        if (!UUID_PATTERN.test(headerOrg)) {
          throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "Organization header is invalid.");
        }
        if (headerOrg !== canonicalOrg) {
          throw new AnalyticsGatewayError(403, "CROSS_TENANT_FORBIDDEN", "Cross-tenant access is forbidden.");
        }
      }

      const safeParams = sanitizeAnalyticsQuery(query, canonicalOrg);

      let validatedOrigin;
      let token;
      try {
        validatedOrigin = validateAnalyticsServiceOrigin(origin, nodeEnv);
        if (!validatedOrigin || typeof fetchImpl !== "function") {
          throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is not configured.");
        }
        decodeAnalyticsSigningKey(signingKey);
        token = signAnalyticsServiceContext({
          keyId,
          signingKey,
          actorUserId,
          sessionTokenHash: canonicalSessionHash,
          organizationId: canonicalOrg,
          role,
          issuer,
          audience,
          issuedAtSeconds: now()
        });
      } catch (error) {
        if (error instanceof AnalyticsGatewayError) throw error;
        if (error instanceof AnalyticsSigningConfigError) {
          throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is not configured.");
        }
        throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is unavailable.");
      }

      const targetUrl = new URL(`/api/v1/analytics/${reportType}`, validatedOrigin);
      const queryString = safeParams.toString();
      if (queryString) targetUrl.search = queryString;

      const controller = new AbortController();
      let timedOut = false;
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new AnalyticsGatewayError(504, "ANALYTICS_TIMEOUT", "Analytics service request timed out."));
        }, safeTimeout);
      });

      const request = (async () => {
        let upstreamResponse;
        try {
          upstreamResponse = await fetchImpl(targetUrl.toString(), {
            method: "GET",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${token}`
            },
            redirect: "error",
            signal: controller.signal
          });
        } catch (error) {
          if (timedOut || controller.signal.aborted || error?.name === "AbortError") {
            throw new AnalyticsGatewayError(504, "ANALYTICS_TIMEOUT", "Analytics service request timed out.");
          }
          throw new AnalyticsGatewayError(502, "ANALYTICS_UPSTREAM_ERROR", "Analytics service is temporarily unavailable.");
        }

        if (upstreamResponse.status === 400 || upstreamResponse.status === 422) {
          throw new AnalyticsGatewayError(400, "INVALID_REQUEST", "Analytics request parameters are invalid.");
        }
        if (upstreamResponse.status === 401 || upstreamResponse.status === 403) {
          throw new AnalyticsGatewayError(502, "ANALYTICS_UPSTREAM_AUTH_ERROR", "Analytics service rejected internal authentication.");
        }
        if (upstreamResponse.status >= 500 || !upstreamResponse.ok) {
          throw new AnalyticsGatewayError(503, "ANALYTICS_UNAVAILABLE", "Analytics service is temporarily unavailable.");
        }

        try {
          return await upstreamResponse.json();
        } catch (error) {
          if (timedOut || controller.signal.aborted || error?.name === "AbortError") {
            throw new AnalyticsGatewayError(504, "ANALYTICS_TIMEOUT", "Analytics service request timed out.");
          }
          throw new AnalyticsGatewayError(502, "ANALYTICS_MALFORMED_RESPONSE", "Analytics service returned an invalid response.");
        }
      })();

      try {
        const payload = await Promise.race([request, deadline]);
        if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.organization_id !== canonicalOrg) {
          throw new AnalyticsGatewayError(502, "ANALYTICS_MALFORMED_RESPONSE", "Analytics service returned an invalid tenant payload.");
        }
        return payload;
      } catch (error) {
        if (error instanceof AnalyticsGatewayError) throw error;
        if (timedOut || controller.signal.aborted || error?.name === "AbortError") {
          throw new AnalyticsGatewayError(504, "ANALYTICS_TIMEOUT", "Analytics service request timed out.");
        }
        throw new AnalyticsGatewayError(502, "ANALYTICS_UPSTREAM_ERROR", "Analytics service is temporarily unavailable.");
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
