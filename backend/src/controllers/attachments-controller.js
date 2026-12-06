import { pipeline } from "node:stream/promises";
import { AttachmentApiError, mapAttachmentDatabaseError } from "../attachments/errors.js";
import { AttachmentInputError } from "../attachments/validation.js";

function sendError(response, error) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  if (error instanceof AttachmentInputError) {
    response.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  const safe = error instanceof AttachmentApiError ? error : mapAttachmentDatabaseError(error);
  response.status(safe.status).json({ error: { code: safe.code, message: safe.message } });
}

function endpoint(operation, project) {
  return async (request, response) => {
    try {
      const result = await operation(request);
      const status = typeof project.status === "function" ? project.status(result) : project.status ?? 200;
      response.status(status).json(project.body(result));
    } catch (error) { sendError(response, error); }
  };
}

function encodeDispositionFilename(filename) {
  return encodeURIComponent(filename).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function createAttachmentsController({ service }) {
  const paths = {
    listProject: endpoint(
      (request) => service.listForProject(request.auth, request.params.organizationId,
        request.params.projectId, request.query),
      { body: (result) => result }
    ),
    uploadProject: endpoint(
      (request) => service.uploadProject(request.auth, request.params.organizationId,
        request.params.projectId, request.headers, request),
      { status: (result) => result.replayed ? 200 : 201,
        body: (result) => ({ attachment: result.attachment, replayed: result.replayed }) }
    ),
    listTask: endpoint(
      (request) => service.listForTask(request.auth, request.params.organizationId,
        request.params.taskId, request.query),
      { body: (result) => result }
    ),
    uploadTask: endpoint(
      (request) => service.uploadTask(request.auth, request.params.organizationId,
        request.params.taskId, request.headers, request),
      { status: (result) => result.replayed ? 200 : 201,
        body: (result) => ({ attachment: result.attachment, replayed: result.replayed }) }
    ),
    getMetadata: endpoint(
      (request) => service.getMetadata(request.auth, request.params.organizationId,
        request.params.attachmentId),
      { body: (attachment) => ({ attachment }) }
    ),
    deleteAttachment: endpoint(
      (request) => service.deleteAttachment(request.auth, request.params.organizationId,
        request.params.attachmentId),
      { body: (attachment) => ({ attachment }) }
    ),
    async download(request, response) {
      let stream;
      try {
        const result = await service.openDownload(request.auth, request.params.organizationId,
          request.params.attachmentId);
        stream = result.stream;
        const filename = encodeDispositionFilename(result.attachment.filename);
        response.statusCode = 200;
        response.setHeader("Content-Type", result.attachment.mediaType);
        response.setHeader("Content-Length", String(result.attachment.byteSize));
        response.setHeader("Content-Disposition", `attachment; filename="attachment"; filename*=UTF-8''${filename}`);
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        await pipeline(stream, response);
      } catch (error) {
        stream?.destroy();
        sendError(response, error);
      }
    }
  };

  return paths;
}
