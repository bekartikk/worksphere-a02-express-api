import { isIP } from "node:net";

export function normalizeIpAddress(address) {
  if (typeof address !== "string") return null;
  const normalized = address.toLowerCase();
  if (normalized.startsWith("::ffff:") && isIP(normalized.slice(7)) === 4) return normalized.slice(7);
  return isIP(normalized) ? normalized : null;
}

export function isPrivateIpAddress(address) {
  const ip = normalizeIpAddress(address);
  if (!ip) return false;
  if (isIP(ip) === 4) {
    const octets = ip.split(".").map(Number);
    return octets[0] === 10 || octets[0] === 127 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168);
  }
  return ip === "::1" || /^f[cd]/i.test(ip);
}

export function parseExactIpAllowlist(value, { required = false, defaults = [] } = {}) {
  if (value === undefined || value === "") {
    if (required) throw new Error("An explicit trusted IP address allowlist is required.");
    return Object.freeze([...defaults]);
  }
  const addresses = value.split(",").map((part) => part.trim());
  if (addresses.some((part) => !part)) throw new Error("The trusted IP address allowlist is invalid.");
  const normalized = addresses.map(normalizeIpAddress);
  if (normalized.some((address) => address === null) || new Set(normalized).size !== normalized.length) {
    throw new Error("The trusted IP address allowlist must contain unique exact IP addresses.");
  }
  return Object.freeze(normalized);
}
