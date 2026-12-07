import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { PermanentJobError } from "./contracts.js";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254"
]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".arpa", ".home", ".lan"];

function isDisallowedIpv4(ip) {
  const octets = ip.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

export function isPrivateOrReservedIp(rawIp) {
  if (typeof rawIp !== "string") return true;
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const family = isIP(ip);
  if (family === 4) return isDisallowedIpv4(ip);
  if (family !== 6) return true;
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const tail = ip.slice("::ffff:".length);
    if (isIP(tail) === 4) return isDisallowedIpv4(tail);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isDisallowedIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    return true;
  }
  const first = parseInt(ip.split(":")[0] || "0", 16);
  return Number.isNaN(first) || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

export async function resolveSafeWebhookDestination(rawUrl, { lookupFn = dnsLookup } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PermanentJobError("Invalid webhook destination URL.", "SSRF_TARGET_BLOCKED");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || (parsed.port && parsed.port !== "443")) {
    throw new PermanentJobError("Webhook destination violates HTTPS policy.", "SSRF_TARGET_BLOCKED");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new PermanentJobError("Webhook destination host is blocked.", "SSRF_TARGET_BLOCKED");
  }
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new PermanentJobError("Webhook destination IP is private or reserved.", "SSRF_TARGET_BLOCKED");
    }
    return { url: parsed.toString(), resolvedAddresses: [{ address: host, family: isIP(host) }] };
  }
  if (!host.includes(".")) {
    throw new PermanentJobError("Single-label webhook hostname is blocked.", "SSRF_TARGET_BLOCKED");
  }
  const resolved = await lookupFn(host, { all: true, verbatim: true });
  if (!Array.isArray(resolved) || resolved.length === 0 || resolved.some((r) => isPrivateOrReservedIp(r?.address))) {
    throw new PermanentJobError("Webhook hostname resolved to a private or unroutable IP.", "SSRF_TARGET_BLOCKED");
  }
  return { url: parsed.toString(), resolvedAddresses: resolved };
}

export async function assertSafeWebhookDestination(rawUrl, { lookupFn = dnsLookup } = {}) {
  const { url } = await resolveSafeWebhookDestination(rawUrl, { lookupFn });
  return url;
}

export function createPinnedDnsLookup(expectedHostname, resolvedAddresses) {
  const canonicalHost = String(expectedHostname ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!canonicalHost || !Array.isArray(resolvedAddresses) || resolvedAddresses.length === 0) {
    throw new PermanentJobError("Pinned webhook lookup requires verified IP addresses.", "SSRF_TARGET_BLOCKED");
  }
  const verified = resolvedAddresses.map((entry) => {
    const address = typeof entry?.address === "string" ? entry.address.trim().replace(/^\[|\]$/g, "") : "";
    const family = entry?.family === 4 || entry?.family === 6 ? entry.family : isIP(address);
    if (!address || (family !== 4 && family !== 6) || isPrivateOrReservedIp(address)) {
      throw new PermanentJobError("Pinned webhook address is private or invalid.", "SSRF_TARGET_BLOCKED");
    }
    return { address, family };
  });

  return function pinnedLookup(hostname, optionsOrCallback, maybeCallback) {
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    const options = typeof optionsOrCallback === "function" ? {} : (optionsOrCallback ?? {});
    const requested = String(hostname ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
    if (requested !== canonicalHost) {
      callback(new PermanentJobError("Hostname mismatch during pinned webhook lookup.", "SSRF_TARGET_BLOCKED"));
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
  requestImpl = httpsRequest
} = {}) {
  const pinnedLookup = createPinnedDnsLookup(expectedHostname, resolvedAddresses);
  const canonicalHost = String(expectedHostname ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();

  return function pinnedHttpsFetch(rawUrl, init = {}) {
    const parsed = new URL(rawUrl);
    const urlHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (parsed.protocol !== "https:" || urlHost !== canonicalHost) {
      return Promise.reject(new PermanentJobError("Pinned worker webhook target mismatch.", "SSRF_TARGET_BLOCKED"));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const req = requestImpl(
        parsed,
        {
          method: init.method ?? "POST",
          headers: init.headers ?? {},
          lookup: pinnedLookup,
          servername: canonicalHost,
          rejectUnauthorized: true,
          agent: false,
          signal: init.signal ?? AbortSignal.timeout(timeoutMs)
        },
        (res) => {
          const status = Number(res.statusCode ?? 0);
          if (status >= 300 && status < 400) {
            res.resume();
            finishReject(new PermanentJobError("Webhook redirects are forbidden.", "SSRF_TARGET_BLOCKED"));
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
            const textBody = Buffer.concat(chunks).toString("utf8");
            resolve({
              ok: status >= 200 && status < 300,
              status,
              text: async () => textBody
            });
          });
          res.on("error", finishReject);
        }
      );

      const verifySocketIp = (socket) => {
        if (socket?.remoteAddress && isPrivateOrReservedIp(socket.remoteAddress)) {
          const err = new PermanentJobError("Connected socket remoteAddress resolved to a private IP.", "SSRF_TARGET_BLOCKED");
          req.destroy(err);
          finishReject(err);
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

export function createSignedWebhookSender({
  resolveWebhookConfig,
  fetchImpl = globalThis.fetch,
  httpsRequestImpl = undefined,
  lookupFn = dnsLookup,
  timeoutMs = 5000,
  nowSecondsFn = () => Math.floor(Date.now() / 1000)
}) {
  if (typeof resolveWebhookConfig !== "function") {
    throw new TypeError("resolveWebhookConfig(organizationId, webhookId) function is required.");
  }
  if (typeof fetchImpl !== "function" && typeof httpsRequestImpl !== "function") {
    throw new TypeError("fetchImpl or httpsRequestImpl function is required.");
  }
  return async function sendWebhookJob(payload, context = {}) {
    const config = await resolveWebhookConfig(payload.organizationId, payload.webhookId);
    if (!config || config.status !== "active" || config.organizationId !== payload.organizationId) {
      throw new PermanentJobError("Tenant webhook configuration is missing or inactive.", "WEBHOOK_NOT_FOUND");
    }
    if (typeof config.signingSecret !== "string" || config.signingSecret.length < 16) {
      throw new PermanentJobError("Webhook signing secret is unavailable.", "WEBHOOK_SECRET_MISSING");
    }

    const { url: safeUrl, resolvedAddresses } = await resolveSafeWebhookDestination(config.targetUrl, { lookupFn });
    const parsedSafe = new URL(safeUrl);
    if (parsedSafe.origin !== payload.targetOrigin) {
      throw new PermanentJobError("Webhook job targetOrigin mismatch.", "WEBHOOK_ORIGIN_MISMATCH");
    }

    const transportFetch = typeof httpsRequestImpl === "function" || fetchImpl === globalThis.fetch
      ? createPinnedHttpsFetch({
          expectedHostname: parsedSafe.hostname,
          resolvedAddresses,
          timeoutMs,
          ...(typeof httpsRequestImpl === "function" ? { requestImpl: httpsRequestImpl } : {})
        })
      : fetchImpl;

    const timestampSeconds = nowSecondsFn();
    const bodyString = JSON.stringify({
      id: payload.deliveryId,
      event: payload.eventType,
      organizationId: payload.organizationId,
      occurredAt: new Date(timestampSeconds * 1000).toISOString(),
      data: payload.body
    });
    const mac = createHmac("sha256", config.signingSecret)
      .update(`${timestampSeconds}.`)
      .update(bodyString, "utf8")
      .digest("hex");

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = context?.signal
      ? (typeof AbortSignal.any === "function"
        ? AbortSignal.any([context.signal, timeoutSignal])
        : context.signal)
      : timeoutSignal;

    let response;
    try {
      if (requestSignal.aborted) {
        throw requestSignal.reason ?? new Error("Webhook request aborted.");
      }
      response = await transportFetch(safeUrl, {
        method: "POST",
        redirect: "error",
        signal: requestSignal,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "WorkSphere-Worker-Webhooks/1.0",
          "X-WorkSphere-Event": payload.eventType,
          "X-WorkSphere-Delivery": payload.deliveryId,
          "X-WorkSphere-Organization": payload.organizationId,
          "X-WorkSphere-Signature": `t=${timestampSeconds},v1=${mac}`
        },
        body: bodyString
      });
    } catch (error) {
      if (error instanceof PermanentJobError) {
        throw error;
      }
      const retryErr = new Error("Outbound webhook network request failed or timed out.");
      retryErr.code = "WEBHOOK_NETWORK_TIMEOUT";
      retryErr.retryable = true;
      throw retryErr;
    }

    if (response.status >= 300 && response.status < 400) {
      throw new PermanentJobError("Webhook redirects are forbidden.", "SSRF_TARGET_BLOCKED");
    }
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      const err = new Error(`Webhook receiver failed with HTTP ${response.status}.`);
      err.code = `UPSTREAM_HTTP_${response.status}`;
      err.retryable = retryable;
      throw err;
    }

    return {
      delivered: true,
      status: response.status,
      deliveryId: payload.deliveryId,
      organizationId: payload.organizationId
    };
  };
}
