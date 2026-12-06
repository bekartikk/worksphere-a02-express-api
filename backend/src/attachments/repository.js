export const ATTACHMENT_COLUMNS = `id, organization_id, project_id, task_id, uploaded_by_user_id,
  display_filename, media_type, byte_size, sha256, lifecycle_state, created_at, updated_at,
  scan_completed_at, storage_deleted_at`;

export async function reserveAttachmentUpload(client, values) {
  return client.query(
    "SELECT * FROM worksphere_auth.reserve_attachment_upload($1, $2, $3, $4, $5, $6)",
    [values.organizationId, values.projectId, values.taskId, values.storageKey, values.displayFilename, values.idempotencyKey]
  );
}

export async function markAttachmentAvailable(client, values) {
  return client.query(
    "SELECT worksphere_auth.mark_attachment_available($1, $2, $3, $4, $5) AS marked",
    [values.attachmentId, values.byteSize, values.mediaType, Buffer.from(values.sha256, "hex"), values.scanPassed]
  );
}

export async function markAttachmentFailed(client, { attachmentId, rejected, errorCode }) {
  return client.query(
    "SELECT worksphere_auth.mark_attachment_failed($1, $2, $3) AS marked",
    [attachmentId, rejected, errorCode]
  );
}

export async function findAttachment(client, organizationId, attachmentId) {
  return client.query(
    `SELECT ${ATTACHMENT_COLUMNS} FROM public.attachments
     WHERE organization_id = $1 AND id = $2`,
    [organizationId, attachmentId]
  );
}

export async function listProjectAttachments(client, organizationId, projectId, { limit, offset }) {
  return client.query(
    `SELECT ${ATTACHMENT_COLUMNS} FROM public.attachments
     WHERE organization_id = $1 AND project_id = $2
     ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
    [organizationId, projectId, limit + 1, offset]
  );
}

export async function listTaskAttachments(client, organizationId, taskId, { limit, offset }) {
  return client.query(
    `SELECT ${ATTACHMENT_COLUMNS} FROM public.attachments
     WHERE organization_id = $1 AND task_id = $2
     ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
    [organizationId, taskId, limit + 1, offset]
  );
}

export async function getAttachmentStorageKey(client, attachmentId) {
  return client.query(
    "SELECT worksphere_auth.get_attachment_storage_key($1) AS storage_key",
    [attachmentId]
  );
}

export async function softDeleteAttachment(client, attachmentId) {
  return client.query(
    "SELECT worksphere_auth.soft_delete_attachment($1) AS deleted",
    [attachmentId]
  );
}
