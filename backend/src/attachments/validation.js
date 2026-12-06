import { createHash } from "node:crypto";
import { Transform } from "node:stream";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const UNSAFE_FILENAME = /[\u0000-\u001f\u007f-\u009f/\\]/u;

export class AttachmentInputError extends Error {
  constructor(message = "Request data is invalid.") {
    super(message);
    this.name = "AttachmentInputError";
    this.status = 400;
    this.code = "INVALID_REQUEST";
  }
}

export class AttachmentTooLargeError extends AttachmentInputError {
  constructor() {
    super("Attachment exceeds the maximum allowed size.");
    this.name = "AttachmentTooLargeError";
    this.status = 413;
    this.code = "ATTACHMENT_TOO_LARGE";
  }
}

export function parseAttachmentId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new AttachmentInputError();
  return value.toLowerCase();
}

export function parseAttachmentUploadHeaders(headers = {}) {
  const contentType = headers["content-type"];
  const filename = headers["x-attachment-filename"];
  const idempotencyKey = headers["idempotency-key"];
  const contentLengthHeader = headers["content-length"];

  if (typeof contentType !== "string" || contentType.trim().toLowerCase() !== "application/octet-stream") {
    throw new AttachmentInputError("Use an application/octet-stream request body.");
  }
  if (typeof filename !== "string") throw new AttachmentInputError();
  const displayFilename = filename.normalize("NFC").trim();
  const filenameLength = [...displayFilename].length;
  if (filenameLength < 1 || filenameLength > 255 || UNSAFE_FILENAME.test(displayFilename) ||
      displayFilename === "." || displayFilename === "..") throw new AttachmentInputError();
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey)) throw new AttachmentInputError();

  let contentLength = null;
  if (contentLengthHeader !== undefined) {
    if (typeof contentLengthHeader !== "string" || !/^\d{1,10}$/.test(contentLengthHeader)) {
      throw new AttachmentInputError();
    }
    contentLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) throw new AttachmentInputError();
    if (contentLength > MAX_ATTACHMENT_BYTES) throw new AttachmentTooLargeError();
  }
  return { displayFilename, idempotencyKey, contentLength };
}

const SIGNATURES = Object.freeze([
  { type: "application/pdf", matches: (bytes) => bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-" },
  { type: "image/png", matches: (bytes) => bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: "image/jpeg", matches: (bytes) => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  { type: "image/webp", matches: (bytes) => bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP" }
]);

export function detectAttachmentMediaType(prefix) {
  if (!Buffer.isBuffer(prefix)) return null;
  return SIGNATURES.find((signature) => signature.matches(prefix))?.type ?? null;
}

export function createAttachmentInspector({ maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ATTACHMENT_BYTES) {
    throw new RangeError("Attachment byte limit is invalid.");
  }
  const digest = createHash("sha256");
  const prefix = [];
  let prefixLength = 0;
  let byteSize = 0;
  let tooLarge = false;
  let result = null;

  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteSize += bytes.length;
      const accepted = bytes.subarray(0, Math.max(0, maxBytes - (byteSize - bytes.length)));
      if (accepted.length !== bytes.length) tooLarge = true;
      if (accepted.length === 0) return callback();
      digest.update(accepted);
      if (prefixLength < 16) {
        const slice = accepted.subarray(0, 16 - prefixLength);
        prefix.push(slice);
        prefixLength += slice.length;
      }
      callback(null, accepted);
    },
    flush(callback) {
      result = {
        byteSize,
        sha256: digest.digest("hex"),
        mediaType: detectAttachmentMediaType(Buffer.concat(prefix, prefixLength)),
        tooLarge
      };
      callback();
    }
  });

  return {
    transform,
    getResult() {
      if (!result) throw new Error("Attachment stream has not completed.");
      if (result.tooLarge) throw new AttachmentTooLargeError();
      return { byteSize: result.byteSize, sha256: result.sha256, mediaType: result.mediaType };
    }
  };
}
