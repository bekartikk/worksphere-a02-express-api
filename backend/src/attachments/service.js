import { randomBytes } from "node:crypto";
import { TenantAccessError, withTenantContext } from "../db/tenant-context.js";
import { loadCurrentOrganizationMembership, canManageTeams } from "../organizations/authorization.js";
import { AttachmentInputError, AttachmentTooLargeError, createAttachmentInspector, parseAttachmentId, parseAttachmentUploadHeaders } from "./validation.js";
import {
  AttachmentApiError, AttachmentConflictError, AttachmentForbiddenError, AttachmentNotFoundError,
  AttachmentUnavailableError, mapAttachmentDatabaseError
} from "./errors.js";
import {
  findAttachment, getAttachmentStorageKey, listProjectAttachments, listTaskAttachments,
  markAttachmentAvailable, markAttachmentFailed, reserveAttachmentUpload, softDeleteAttachment
} from "./repository.js";
import { isMalwareScanner } from "./malware-scanner.js";
import { assertAttachmentStorage } from "./storage/interface.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAGE_DEFAULT = 50;
const PAGE_MAX = 100;
const MANAGERS = new Set(["owner", "admin", "manager"]);
const DEFAULT_SCANNER_TIMEOUT_MS = 30_000;

function parseId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new AttachmentInputError();
  return value.toLowerCase();
}

export function parseAttachmentListQuery(query = {}) {
  if (!query || typeof query !== "object" || Array.isArray(query) ||
      Object.keys(query).some((key) => !["limit", "offset"].includes(key))) throw new AttachmentInputError();
  const parseInteger = (value, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
    if (typeof value === "string" && /^\d{1,7}$/.test(value)) return Number(value);
    return NaN;
  };
  const limit = parseInteger(query.limit, PAGE_DEFAULT);
  const offset = parseInteger(query.offset, 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_MAX ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw new AttachmentInputError();
  return { limit, offset };
}

function toAttachment(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    taskId: row.task_id,
    uploadedByUserId: row.uploaded_by_user_id,
    filename: row.display_filename,
    mediaType: row.media_type,
    byteSize: row.byte_size === null ? null : Number(row.byte_size),
    state: row.lifecycle_state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    scanCompletedAt: row.scan_completed_at,
    storageDeletedAt: row.storage_deleted_at
  };
}

function page(result, options) {
  const hasMore = result.rows.length > options.limit;
  return {
    attachments: result.rows.slice(0, options.limit).map(toAttachment),
    nextOffset: hasMore ? options.offset + options.limit : null
  };
}

function safeErrorCode(error) {
  if (error instanceof AttachmentTooLargeError) return "FILE_TOO_LARGE";
  if (error instanceof AttachmentInputError) return "FILE_INVALID";
  if (error?.code === "UNSUPPORTED_MEDIA_TYPE") return "UNSUPPORTED_MEDIA";
  if (error?.code === "ATTACHMENT_REJECTED") return "SCAN_REJECTED";
  if (error?.code === "SCANNER_UNAVAILABLE") return "SCANNER_UNAVAILABLE";
  return "UPLOAD_FAILED";
}

function safePublicUploadError(error) {
  if (error instanceof AttachmentApiError) return error;
  if (error instanceof AttachmentInputError) return new AttachmentApiError(error.status, error.code, error.message);
  return mapAttachmentDatabaseError(error);
}

function resumeRequest(request) {
  if (request && !request.destroyed && !request.readableEnded) request.resume();
}

export function createAttachmentService({
  pool, storage, scanner, logger, scanTimeoutMs = DEFAULT_SCANNER_TIMEOUT_MS
} = {}) {
  if (!Number.isSafeInteger(scanTimeoutMs) || scanTimeoutMs < 1) {
    throw new TypeError("scanTimeoutMs must be a positive integer.");
  }
  const storageProvider = storage ? assertAttachmentStorage(storage) : null;
  let scannerBusy = false;
  let scannerQuarantined = false;

  function logSafe(event, fields = {}) {
    if (typeof logger?.info !== "function") return;
    try { logger.info({ component: "attachments", event, ...fields }); } catch { /* logging does not change attachment state */ }
  }

  async function scanWithDeadline(scanStream, details) {
    if (scannerBusy || scannerQuarantined) return { status: "unavailable" };
    const controller = new AbortController();
    let timer;
    scannerBusy = true;
    const scanOutcome = Promise.resolve()
      .then(() => scanner.scan(scanStream, { ...details, signal: controller.signal }))
      .then(
        (result) => ({ status: "completed", result }),
        () => ({ status: "unavailable" })
      )
      .finally(() => {
        scannerBusy = false;
      });
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        // AbortSignal is cooperative. Quarantine this scanner instance on timeout
        // so a scanner that ignores cancellation cannot accumulate more work.
        scannerQuarantined = true;
        controller.abort();
        try { scanStream.destroy(); } catch { /* A failed stream teardown remains unavailable. */ }
        resolve({ status: "timeout" });
      }, scanTimeoutMs);
    });

    try {
      return await Promise.race([scanOutcome, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort();
      if (!scanStream.destroyed) scanStream.destroy();
    }
  }

  async function inTenant(auth, organizationId, callback) {
    try {
      return await withTenantContext(pool, {
        sessionTokenHash: auth?.sessionTokenHash,
        organizationId: parseId(organizationId)
      }, callback);
    } catch (error) {
      if (error instanceof AttachmentApiError || error instanceof AttachmentInputError) throw error;
      if (error instanceof TenantAccessError) throw new AttachmentNotFoundError();
      throw mapAttachmentDatabaseError(error);
    }
  }

  async function requireMembership(client, organizationId) {
    try { return await loadCurrentOrganizationMembership(client, organizationId); }
    catch (error) {
      if (error instanceof AttachmentApiError) throw error;
      throw new AttachmentNotFoundError();
    }
  }

  async function checkProject(client, organizationId, projectId) {
    const result = await client.query(
      "SELECT id, archived_at FROM public.projects WHERE organization_id = $1 AND id = $2",
      [organizationId, projectId]
    );
    if (!result.rows[0]) throw new AttachmentNotFoundError();
    return result.rows[0];
  }

  async function checkTask(client, organizationId, taskId) {
    const result = await client.query(
      `SELECT task.id, task.project_id, task.assignee_user_id,
              task.archived_at AS task_archived_at, project.archived_at AS project_archived_at
       FROM public.tasks AS task
       JOIN public.projects AS project
         ON project.id = task.project_id AND project.organization_id = task.organization_id
       WHERE task.organization_id = $1 AND task.id = $2`,
      [organizationId, taskId]
    );
    if (!result.rows[0]) throw new AttachmentNotFoundError();
    return result.rows[0];
  }

  async function requireUploadPermission(client, organizationId, projectId, taskId, membership) {
    if (!MANAGERS.has(membership.role) && membership.role !== "member") throw new AttachmentForbiddenError();
    if (taskId === null) {
      const project = await checkProject(client, organizationId, projectId);
      if (project.archived_at) throw new AttachmentConflictError();
      if (!MANAGERS.has(membership.role)) throw new AttachmentForbiddenError();
      return projectId;
    }
    const task = await checkTask(client, organizationId, taskId);
    if (projectId !== null && task.project_id !== projectId) throw new AttachmentNotFoundError();
    if (task.project_archived_at || task.task_archived_at) throw new AttachmentConflictError();
    if (membership.role === "member" && task.assignee_user_id !== membership.actorId) throw new AttachmentForbiddenError();
    return task.project_id;
  }

  async function listForProject(auth, organizationId, projectId, query) {
    const orgId = parseId(organizationId);
    const parentId = parseId(projectId);
    const options = parseAttachmentListQuery(query);
    return inTenant(auth, orgId, async (client) => {
      await requireMembership(client, orgId);
      await checkProject(client, orgId, parentId);
      return page(await listProjectAttachments(client, orgId, parentId, options), options);
    });
  }

  async function listForTask(auth, organizationId, taskId, query) {
    const orgId = parseId(organizationId);
    const parentId = parseId(taskId);
    const options = parseAttachmentListQuery(query);
    return inTenant(auth, orgId, async (client) => {
      await requireMembership(client, orgId);
      await checkTask(client, orgId, parentId);
      return page(await listTaskAttachments(client, orgId, parentId, options), options);
    });
  }

  async function getMetadata(auth, organizationId, attachmentId) {
    const orgId = parseId(organizationId);
    const id = parseAttachmentId(attachmentId);
    return inTenant(auth, orgId, async (client) => {
      await requireMembership(client, orgId);
      const result = await findAttachment(client, orgId, id);
      if (!result.rows[0]) throw new AttachmentNotFoundError();
      return toAttachment(result.rows[0]);
    });
  }

  async function openDownload(auth, organizationId, attachmentId) {
    if (!storageProvider) throw new AttachmentUnavailableError();
    const orgId = parseId(organizationId);
    const id = parseAttachmentId(attachmentId);
    const result = await inTenant(auth, orgId, async (client) => {
      await requireMembership(client, orgId);
      const found = await findAttachment(client, orgId, id);
      const row = found.rows[0];
      if (!row || row.lifecycle_state !== "available" || row.storage_deleted_at) throw new AttachmentNotFoundError();
      const keyResult = await getAttachmentStorageKey(client, id);
      const storageKey = keyResult.rows[0]?.storage_key;
      if (!storageKey) throw new AttachmentNotFoundError();
      return { attachment: toAttachment(row), storageKey };
    });
    try {
      return { attachment: result.attachment, stream: await storageProvider.openReadStream(result.storageKey) };
    } catch {
      throw new AttachmentUnavailableError("ATTACHMENT_CONTENT_UNAVAILABLE", "Attachment content is temporarily unavailable.");
    }
  }

  async function deleteAttachment(auth, organizationId, attachmentId) {
    const orgId = parseId(organizationId);
    const id = parseAttachmentId(attachmentId);
    return inTenant(auth, orgId, async (client) => {
      const membership = await requireMembership(client, orgId);
      const found = await findAttachment(client, orgId, id);
      const row = found.rows[0];
      if (!row) throw new AttachmentNotFoundError();
      if (!MANAGERS.has(membership.role)) {
        if (membership.role !== "member" || row.uploaded_by_user_id !== membership.actorId || !row.task_id) {
          throw new AttachmentForbiddenError();
        }
        const task = await checkTask(client, orgId, row.task_id);
        if (task.assignee_user_id !== membership.actorId) throw new AttachmentForbiddenError();
      }
      if (row.lifecycle_state !== "available") throw new AttachmentNotFoundError();
      await softDeleteAttachment(client, id);
      logSafe("soft_delete", { outcome: "deleted" });
      return { id, state: "deleted" };
    });
  }

  async function failReservation(auth, organizationId, attachmentId, rejected, errorCode) {
    return inTenant(auth, organizationId, (client) => markAttachmentFailed(client, {
      attachmentId, rejected, errorCode
    }));
  }

  async function upload(auth, organizationId, { projectId, taskId }, headers, request) {
    let orgId;
    let project;
    let task;
    let input;
    try {
      orgId = parseId(organizationId);
      project = projectId === null ? null : parseId(projectId);
      task = taskId === null ? null : parseId(taskId);
      input = parseAttachmentUploadHeaders(headers);
    } catch (error) {
      resumeRequest(request);
      throw error;
    }

    if (scannerQuarantined) {
      resumeRequest(request);
      logSafe("upload", { outcome: "failed", errorCode: "SCANNER_UNAVAILABLE" });
      throw new AttachmentUnavailableError("SCANNER_UNAVAILABLE", "Attachment scanning is unavailable.");
    }

    let reservation;
    try {
      reservation = await inTenant(auth, orgId, async (client) => {
        const membership = await requireMembership(client, orgId);
        const resolvedProjectId = await requireUploadPermission(client, orgId, project, task, membership);
        const result = await reserveAttachmentUpload(client, {
          organizationId: orgId,
          projectId: resolvedProjectId,
          taskId: task,
          storageKey: randomBytes(32).toString("hex"),
          displayFilename: input.displayFilename,
          idempotencyKey: input.idempotencyKey
        });
        return result.rows[0];
      });
    } catch (error) {
      resumeRequest(request);
      throw error;
    }
    if (!reservation) throw new AttachmentUnavailableError();

    if (reservation.replayed) {
      resumeRequest(request);
      if (reservation.lifecycle_state === "pending") throw new AttachmentConflictError();
      return { attachment: await getMetadata(auth, orgId, reservation.attachment_id), replayed: true };
    }

    const key = reservation.storage_key;
    const attachmentId = reservation.attachment_id;
    let pendingWritten = false;
    let finalizationStarted = false;
    let uploadFailure;
    try {
      if (!storageProvider) throw new AttachmentUnavailableError("ATTACHMENT_STORAGE_UNAVAILABLE", "Attachment storage is unavailable.");
      if (!isMalwareScanner(scanner)) {
        resumeRequest(request);
        logSafe("upload", { outcome: "failed", errorCode: "SCANNER_UNAVAILABLE" });
        throw new AttachmentUnavailableError("SCANNER_UNAVAILABLE", "Attachment scanning is unavailable.");
      }

      const inspector = createAttachmentInspector();
      await storageProvider.writePending(key, request, inspector.transform);
      pendingWritten = true;
      const inspected = inspector.getResult();
      if (input.contentLength !== null && inspected.byteSize !== input.contentLength) {
        throw new AttachmentInputError("Attachment length does not match Content-Length.");
      }
      if (!inspected.mediaType) {
        throw new AttachmentApiError(415, "UNSUPPORTED_MEDIA_TYPE", "The file type is not supported.");
      }

      const scanStream = await storageProvider.openPending(key);
      const scanOutcome = await scanWithDeadline(scanStream, {
        mediaType: inspected.mediaType, byteSize: inspected.byteSize, sha256: inspected.sha256
      });
      const scanResult = scanOutcome.status === "completed" ? scanOutcome.result : { status: "unavailable" };
      if (scanResult?.status !== "clean") {
        const rejected = scanResult?.status === "infected";
        const error = rejected
          ? new AttachmentApiError(422, "ATTACHMENT_REJECTED", "The file did not pass security scanning.")
          : new AttachmentUnavailableError("SCANNER_UNAVAILABLE", "Attachment scanning is unavailable.");
        throw error;
      }

      await storageProvider.promotePending(key);
      finalizationStarted = true;
      await inTenant(auth, orgId, async (client) => {
        await markAttachmentAvailable(client, {
          attachmentId, byteSize: inspected.byteSize, mediaType: inspected.mediaType,
          sha256: inspected.sha256, scanPassed: true
        });
      });
      logSafe("upload", { outcome: "available", mediaType: inspected.mediaType, byteSize: inspected.byteSize });
      return { attachment: await getMetadata(auth, orgId, attachmentId), replayed: false };
    } catch (error) {
      uploadFailure = error;
      if (!finalizationStarted) {
        const rejected = error instanceof AttachmentInputError ||
          error?.code === "ATTACHMENT_REJECTED" || error?.code === "UNSUPPORTED_MEDIA_TYPE";
        logSafe("upload", { outcome: rejected ? "rejected" : "failed", errorCode: safeErrorCode(error) });
        try { await failReservation(auth, orgId, attachmentId, rejected, safeErrorCode(error)); }
        catch {
          logSafe("reservation_cleanup", { outcome: "failed", errorCode: "CLEANUP_FAILED" });
        }
        try { if (pendingWritten) await storageProvider?.deletePending(key); }
        catch {
          logSafe("storage_cleanup", { outcome: "failed", errorCode: "CLEANUP_FAILED" });
        }
      }
    }
    throw safePublicUploadError(uploadFailure);
  }

  return Object.freeze({
    listForProject,
    listForTask,
    getMetadata,
    openDownload,
    deleteAttachment,
    uploadProject: (auth, organizationId, projectId, headers, request) =>
      upload(auth, organizationId, { projectId, taskId: null }, headers, request),
    uploadTask: (auth, organizationId, taskId, headers, request) =>
      upload(auth, organizationId, { projectId: null, taskId }, headers, request)
  });
}
