import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink, link } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { AttachmentInputError } from "../validation.js";
import { assertAttachmentStorage } from "./interface.js";

const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(MODULE_DIRECTORY, "../../../../");
const STORAGE_KEY = /^[0-9a-f]{64}$/;

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function normalizedPath(value) {
  const resolved = path.resolve(value).replace(/^\\\\\?\\/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validateStorageKey(storageKey) {
  if (typeof storageKey !== "string" || !STORAGE_KEY.test(storageKey)) throw new AttachmentInputError();
  return storageKey;
}

export function createLocalFilesystemStorage({ rootDirectory } = {}) {
  if (typeof rootDirectory !== "string" || !path.isAbsolute(rootDirectory)) {
    throw new AttachmentInputError("A private absolute attachment storage directory is required.");
  }
  const root = path.resolve(rootDirectory);
  if (isWithin(REPOSITORY_ROOT, root)) {
    throw new AttachmentInputError("Attachment storage must be outside the application repository.");
  }
  async function ensureRoot() {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AttachmentInputError("Attachment storage root is unsafe.");
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw new AttachmentInputError("Attachment storage permissions are too broad.");
    }
    const canonical = await realpath(root);
    if (normalizedPath(canonical) !== normalizedPath(root)) throw new AttachmentInputError("Attachment storage root is unsafe.");
  }

  function pendingPath(key) { return path.join(root, `${validateStorageKey(key)}.pending`); }
  function contentPath(key) { return path.join(root, validateStorageKey(key)); }

  const storage = {
    async writePending(storageKey, readable, transform) {
      validateStorageKey(storageKey);
      await ensureRoot();
      const target = pendingPath(storageKey);
      let createdByThisCall = false;
      const destination = createWriteStream(target, { flags: "wx", mode: 0o600 });
      destination.once("open", () => { createdByThisCall = true; });
      try {
        await pipeline(readable, transform, destination);
      } catch (error) {
        if (createdByThisCall) {
          try { await unlink(target); } catch { /* cleanup worker retries by opaque key */ }
        }
        throw error;
      }
    },
    async openPending(storageKey) {
      validateStorageKey(storageKey);
      await ensureRoot();
      return openRegularFile(pendingPath(storageKey));
    },
    async promotePending(storageKey) {
      validateStorageKey(storageKey);
      await ensureRoot();
      const pending = pendingPath(storageKey);
      const content = contentPath(storageKey);
      try {
        await link(pending, content); // link fails closed if the destination already exists
      } catch (error) {
        if (process.platform !== "win32" || error?.code !== "EPERM") throw error;
        let createdByFallback = false;
        const destination = createWriteStream(content, { flags: "wx", mode: 0o600 });
        destination.once("open", () => { createdByFallback = true; });
        try {
          await pipeline(createReadStream(pending), destination);
        } catch (copyError) {
          if (createdByFallback) {
            try { await unlink(content); } catch { /* cleanup worker can remove the opaque key */ }
          }
          throw copyError;
        }
      }
      try { await unlink(pending); }
      catch (error) {
        try { await unlink(content); } catch { /* cleanup worker can remove the opaque key */ }
        throw error;
      }
    },
    async openReadStream(storageKey) {
      validateStorageKey(storageKey);
      await ensureRoot();
      return openRegularFile(contentPath(storageKey));
    },
    async deletePending(storageKey) {
      validateStorageKey(storageKey);
      await ensureRoot();
      try { await unlink(pendingPath(storageKey)); }
      catch (error) { if (error?.code !== "ENOENT") throw error; }
      return true;
    },
    async delete(storageKey) {
      validateStorageKey(storageKey);
      await ensureRoot();
      for (const target of [contentPath(storageKey), pendingPath(storageKey)]) {
        try { await unlink(target); }
        catch (error) { if (error?.code !== "ENOENT") throw error; }
      }
      return true;
    }
  };

  async function openRegularFile(target) {
    const flags = fsConstants.O_RDONLY | (Number.isInteger(fsConstants.O_NOFOLLOW) ? fsConstants.O_NOFOLLOW : 0);
    const handle = await open(target, flags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new AttachmentInputError("Attachment storage object is invalid.");
      return handle.createReadStream({ autoClose: true });
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  return assertAttachmentStorage(storage);
}
