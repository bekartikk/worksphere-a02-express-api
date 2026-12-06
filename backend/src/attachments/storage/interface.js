import { AttachmentInputError } from "../validation.js";

const REQUIRED_METHODS = Object.freeze([
  "writePending", "openPending", "promotePending", "openReadStream", "deletePending", "delete"
]);

/** Provider-independent contract; implementations never expose physical paths. */
export function assertAttachmentStorage(storage) {
  if (!storage || REQUIRED_METHODS.some((method) => typeof storage[method] !== "function")) {
    throw new AttachmentInputError("Attachment storage is unavailable.");
  }
  return storage;
}
