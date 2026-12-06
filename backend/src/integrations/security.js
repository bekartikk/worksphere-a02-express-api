import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

const MAX_DEFAULT_SKEW_SECONDS = 300;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SENSITIVE_KEY_PATTERN = /(password|secret|token|cookie|authorization|hmac|signing|credential|key_bytes|private|api_?key)/i;
const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local", ".internal", ".arpa", ".home", ".lan"];
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254"
]);

export class IntegrationSecurityError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "IntegrationSecurityError";
    this.status = status;
    this.code = code;
  }
}

export class SsrfBlockedError extends IntegrationSecurityError {
  constructor(message = "Target integration URL is blocked by outbound security policy.") {
    super(400, "SSRF_TARGET_BLOCKED", message);
    this.name = "SsrfBlockedError";
  }
}

export class WebhookSignatureError extends IntegrationSecurityError {
  constructor(message = "Webhook signature verification failed.") {
    super(401, "INVALID_WEBHOOK_SIGNATURE", message);
    this.name = "WebhookSignatureError";
  }
}

export class WebhookReplayError extends IntegrationSecurityError {
  constructor(code = "WEBHOOK_REPLAY_DETECTED", message = "Webhook delivery was already processed.") {
    super(409, code, message);
    this.name = "WebhookReplayError";
  }
}

function parseIpv4Int(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isDisallowedIpv4(ip) {
  const n = parseIpv4Int(ip);
  if (n === null) return true;
  const o1 = (n >>> 24) & 0xff;
  const o2 = (n >>> 16) & 0xff;
  const o3 = (n >>> 8) & 0xff;
  if (o1 === 0) return true; // 0.0.0.0/8 ("this host")
  if (o1 === 10) return true; // 10.0.0.0/8 RFC1918
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // 100.64.0.0/10 CGNAT
  if (o1 === 127) return true; // 127.0.0.0/8 loopback
  if (o1 === 169 && o2 === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // 172.16.0.0/12 RFC1918
  if (o1 === 192 && o2 === 0 && o3 === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (o1 === 192 && o2 === 0 && o3 === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (o1 === 192 && o2 === 168) return true; // 192.168.0.0/16 RFC1918
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return true; // 198.18.0.0/15 benchmarking
  if (o1 === 198 && o2 === 51 && o3 === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (o1 === 203 && o2 === 0 && o3 === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (o1 >= 224) return true; // multicast & reserved (224.0.0.0/4+)
  return false;
}

export function isDisallowedIpAddress(rawIp) {
  if (typeof rawIp !== "string") return true;
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const family = isIP(trimmed);
  if (family === 4) return isDisallowedIpv4(trimmed);
  if (family !== 6) return true;

  if (trimmed === "::" || trimmed === "::1") return true;
  // IPv4-mapped IPv6 (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (trimmed.startsWith("::ffff:")) {
    const tail = trimmed.slice("::ffff:".length);
    if (isIP(tail) === 4) return isDisallowedIpv4(tail);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isDisallowedIpv4(dotted);
    }
    return true;
  }

  const firstGroup = trimmed.split(":")[0] || "0";
  const prefix = parseInt(firstGroup, 16);
  if (Number.isNaN(prefix)) return true;
  if ((prefix & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique local address
  if ((prefix & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-local
  if ((prefix & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  return false;
}

export function assertSafeOutboundWebhookUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 2048) {
    throw new SsrfBlockedError("Webhook URL must be a non-empty HTTPS URL.");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SsrfBlockedError("Webhook URL is malformed.");
  }
  if (parsed.protocol !== "https:") {
    throw new SsrfBlockedError("Webhook targets must use HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError("Webhook URLs cannot embed credentials.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new SsrfBlockedError("Webhook targets may use only standard HTTPS port 443.");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname)) {
    throw new SsrfBlockedError("Internal or metadata hostnames are forbidden.");
  }
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw new SsrfBlockedError("Private/local domain suffixes are forbidden.");
  }
  if (isIP(hostname) !== 0) {
    if (isDisallowedIpAddress(hostname)) {
      throw new SsrfBlockedError("Private, loopback, link-local, or reserved IP literals are forbidden.");
    }
  } else if (!hostname.includes(".")) {
    throw new SsrfBlockedError("Single-label internal hostnames are forbidden.");
  }
  return parsed.toString();
}

export async function resolveAndVerifySafeHost(rawUrl, { lookupFn = dnsLookup } = {}) {
  const safeUrl = assertSafeOutboundWebhookUrl(rawUrl);
  const hostname = new URL(safeUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(hostname) !== 0) {
    return { url: safeUrl, resolvedAddresses: [{ address: hostname, family: isIP(hostname) }] };
  }
  let addresses;
  try {
    addresses = await lookupFn(hostname, { all: true, verbatim: true });
  } catch {
    throw new IntegrationSecurityError(502, "WEBHOOK_DNS_FAILED", "Target webhook host could not be resolved.");
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new IntegrationSecurityError(502, "WEBHOOK_DNS_FAILED", "Target webhook host returned no DNS records.");
  }
  for (const record of addresses) {
    if (isDisallowedIpAddress(record?.address)) {
      throw new SsrfBlockedError("Target hostname resolved to a disallowed internal or reserved IP address.");
    }
  }
  return { url: safeUrl, resolvedAddresses: addresses };
}

export function createPinnedDnsLookup(expectedHostname, resolvedAddresses, { isDisallowedIpFn = isDisallowedIpAddress } = {}) {
  const canonicalHost = String(expectedHostname ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!canonicalHost || !Array.isArray(resolvedAddresses) || resolvedAddresses.length === 0) {
    throw new SsrfBlockedError("Pinned webhook DNS lookup requires pre-verified IP addresses.");
  }
  const verified = resolvedAddresses.map((entry) => {
    const address = typeof entry?.address === "string" ? entry.address.trim().replace(/^\[|\]$/g, "") : "";
    const family = entry?.family === 4 || entry?.family === 6 ? entry.family : isIP(address);
    if (!address || (family !== 4 && family !== 6) || isDisallowedIpFn(address)) {
      throw new SsrfBlockedError("Pinned webhook address list contains a disallowed or invalid IP.");
    }
    return { address, family };
  });

  return function pinnedLookup(hostname, optionsOrCallback, maybeCallback) {
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    const options = typeof optionsOrCallback === "function" ? {} : (optionsOrCallback ?? {});
    const requested = String(hostname ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
    if (requested !== canonicalHost) {
      callback(new SsrfBlockedError("Hostname mismatch during pinned webhook lookup."));
      return;
    }
    if (options.all) {
      callback(null, verified.map((entry) => ({ address: entry.address, family: entry.family })));
      return;
    }
    callback(null, verified[0].address, verified[0].family);
  };
}

export function createPinnedHttpsFetch({
  expectedHostname,
  resolvedAddresses,
  timeoutMs = 5000,
  requestImpl = httpsRequest,
  isDisallowedIpFn = isDisallowedIpAddress
} = {}) {
  const pinnedLookup = createPinnedDnsLookup(expectedHostname, resolvedAddresses, { isDisallowedIpFn });
  const canonicalHost = String(expectedHostname ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();

  return function pinnedHttpsFetch(rawUrl, init = {}) {
    const parsed = new URL(assertSafeOutboundWebhookUrl(rawUrl));
    const urlHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (urlHost !== canonicalHost) {
      return Promise.reject(new SsrfBlockedError("Pinned transport host mismatch."));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timerId = null;
      const clearTimer = () => {
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimer();
        reject(err);
      };

      const controller = new AbortController();
      if (init.signal) {
        if (init.signal.aborted) {
          finishReject(init.signal.reason ?? new Error("Webhook request aborted."));
          return;
        }
        init.signal.addEventListener("abort", () => controller.abort(init.signal.reason), { once: true });
      }
      timerId = setTimeout(() => controller.abort(new Error("Webhook request timeout.")), timeoutMs);

      const req = requestImpl(
        parsed,
        {
          method: init.method ?? "POST",
          headers: init.headers ?? {},
          lookup: pinnedLookup,
          servername: canonicalHost,
          rejectUnauthorized: true,
          agent: false,
          signal: controller.signal
        },
        (res) => {
          const status = Number(res.statusCode ?? 0);
          if (status >= 300 && status < 400) {
            res.resume();
            finishReject(new SsrfBlockedError("Webhook redirects are forbidden."));
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          res.on("data", (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes <= 65536) chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimer();
            const bodyText = Buffer.concat(chunks).toString("utf8");
            resolve({
              ok: status >= 200 && status < 300,
              status,
              text: async () => bodyText
            });
          });
          res.on("error", finishReject);
        }
      );

      const verifySocketIp = (socket) => {
        if (socket?.remoteAddress && isDisallowedIpFn(socket.remoteAddress)) {
          const ssrfError = new SsrfBlockedError("Connected socket remoteAddress resolved to a disallowed IP.");
          req.destroy(ssrfError);
          finishReject(ssrfError);
        }
      };
      req.on("socket", (socket) => {
        if (!socket) return;
        verifySocketIp(socket);
        socket.once("connect", () => verifySocketIp(socket));
      });
      req.on("error", finishReject);
      if (init.body !== undefined && init.body !== null) {
        req.write(init.body);
      }
      req.end();
    });
  };
}

function timingSafeHexCompare(expectedHex, candidateHex) {
  if (typeof candidateHex !== "string" || !/^[0-9a-f]+$/i.test(candidateHex)) return false;
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "hex");
  const candidateBuf = Buffer.from(candidateHex.toLowerCase(), "hex");
  if (expectedBuf.length !== candidateBuf.length || expectedBuf.length === 0) return false;
  return timingSafeEqual(expectedBuf, candidateBuf);
}

function toRawBuffer(rawBody) {
  if (Buffer.isBuffer(rawBody)) return rawBody;
  if (typeof rawBody === "string") return Buffer.from(rawBody, "utf8");
  throw new WebhookSignatureError("Raw request body bytes are required for signature verification.");
}

export function normalizeUuid(value, label = "identifier") {
  if (typeof value !== "string" || !UUID_PATTERN.test(value.trim())) {
    throw new IntegrationSecurityError(400, "INVALID_REQUEST", `Valid UUID is required for ${label}.`);
  }
  return value.trim().toLowerCase();
}

export function assertNoSensitiveMetadata(value, depth = 0) {
  if (depth > 8) throw new IntegrationSecurityError(400, "INVALID_REQUEST", "Payload nesting depth exceeded.");
  if (Array.isArray(value)) {
    for (const item of value) assertNoSensitiveMetadata(item, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      throw new IntegrationSecurityError(400, "INVALID_REQUEST", `Sensitive field "${key}" is not allowed in payloads or metadata.`);
    }
    assertNoSensitiveMetadata(entry, depth + 1);
  }
}

export function signWorkSphereWebhookPayload({
  secret,
  payload,
  timestampSeconds = Math.floor(Date.now() / 1000)
}) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new Error("Webhook signing secret must be at least 16 characters.");
  }
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
    throw new TypeError("timestampSeconds must be a positive integer.");
  }
  const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
  const digest = createHmac("sha256", secret)
    .update(`${timestampSeconds}.`)
    .update(rawBody, "utf8")
    .digest("hex");
  return {
    timestampSeconds,
    rawBody,
    signatureHeader: `t=${timestampSeconds},v1=${digest}`
  };
}

export function verifyWorkSphereWebhookSignature({
  secret,
  signatureHeader,
  rawBody,
  nowSeconds = Math.floor(Date.now() / 1000),
  maxSkewSeconds = MAX_DEFAULT_SKEW_SECONDS
}) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new WebhookSignatureError("Integration signing secret is not configured.");
  }
  if (typeof signatureHeader !== "string" || !signatureHeader.trim()) {
    throw new WebhookSignatureError("Missing X-WorkSphere-Signature header.");
  }
  const parts = Object.create(null);
  for (const token of signatureHeader.split(",")) {
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    const k = token.slice(0, eq).trim();
    const v = token.slice(eq + 1).trim();
    if (k === "t" || k === "v1") parts[k] = v;
  }
  if (!parts.t || !/^\d+$/.test(parts.t) || !parts.v1) {
    throw new WebhookSignatureError("Malformed X-WorkSphere-Signature header.");
  }
  const timestamp = Number(parts.t);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > maxSkewSeconds) {
    throw new WebhookSignatureError("Webhook timestamp is outside the accepted replay window.");
  }
  const bodyBuf = toRawBuffer(rawBody);
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(bodyBuf)
    .digest("hex");
  if (!timingSafeHexCompare(expected, parts.v1)) {
    throw new WebhookSignatureError("Webhook HMAC signature mismatch.");
  }
  return { verified: true, timestampSeconds: timestamp };
}

export function verifyGitHubWebhookSignature({ secret, signatureHeader, rawBody }) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new WebhookSignatureError("GitHub webhook secret is not configured.");
  }
  if (typeof signatureHeader !== "string" || !signatureHeader.startsWith("sha256=")) {
    throw new WebhookSignatureError("Missing or malformed X-Hub-Signature-256 header.");
  }
  const bodyBuf = toRawBuffer(rawBody);
  const expected = createHmac("sha256", secret).update(bodyBuf).digest("hex");
  if (!timingSafeHexCompare(expected, signatureHeader.slice("sha256=".length))) {
    throw new WebhookSignatureError("GitHub webhook signature mismatch.");
  }
  return { verified: true };
}

export function verifySlackWebhookSignature({
  signingSecret,
  signatureHeader,
  timestampHeader,
  rawBody,
  nowSeconds = Math.floor(Date.now() / 1000),
  maxSkewSeconds = MAX_DEFAULT_SKEW_SECONDS
}) {
  if (typeof signingSecret !== "string" || signingSecret.length < 16) {
    throw new WebhookSignatureError("Slack signing secret is not configured.");
  }
  if (typeof timestampHeader !== "string" || !/^\d+$/.test(timestampHeader.trim())) {
    throw new WebhookSignatureError("Missing or invalid X-Slack-Request-Timestamp header.");
  }
  const timestamp = Number(timestampHeader.trim());
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > maxSkewSeconds) {
    throw new WebhookSignatureError("Slack webhook timestamp is outside the accepted replay window.");
  }
  if (typeof signatureHeader !== "string" || !signatureHeader.startsWith("v0=")) {
    throw new WebhookSignatureError("Missing or malformed X-Slack-Signature header.");
  }
  const bodyBuf = toRawBuffer(rawBody);
  const expected = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:`)
    .update(bodyBuf)
    .digest("hex");
  if (!timingSafeHexCompare(expected, signatureHeader.slice("v0=".length))) {
    throw new WebhookSignatureError("Slack webhook signature mismatch.");
  }
  return { verified: true, timestampSeconds: timestamp };
}

export function sanitizeIntegrationRecord(record) {
  if (!record || typeof record !== "object") return null;
  const sanitized = {
    id: record.id,
    organizationId: record.organizationId,
    provider: record.provider,
    name: record.name,
    status: record.status,
    targetUrl: record.targetUrl ?? null,
    events: Array.isArray(record.events) ? [...record.events] : [],
    hasSigningSecret: record.hasSigningSecret === true || Boolean(record.signingSecret),
    secretFingerprint: record.secretFingerprint ?? null,
    createdByUserId: record.createdByUserId,
    createdAt: record.createdAt
  };
  return Object.freeze(sanitized);
}
