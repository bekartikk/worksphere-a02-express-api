"use client";

import { useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ApiError, uploadAttachment, validateAttachmentFile, type AttachmentRecord, type AttachmentUploadTarget } from "@/lib/api.mjs";

export function AttachmentUpload({
  organizationId,
  projectId,
  taskId,
  onUploadComplete
}: Readonly<{
  organizationId: string;
  projectId?: string;
  taskId?: string;
  onUploadComplete?: (attachment: AttachmentRecord) => void;
}>) {
  const id = useId().replaceAll(":", "");
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [uploadKey, setUploadKey] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.currentTarget.files?.[0] ?? null;
    setSuccess(null);
    setSubmitError(null);
    const validationMessage = selected ? validateAttachmentFile(selected) : null;
    if (validationMessage) {
      setFile(null);
      setUploadKey(null);
      setFieldError(validationMessage);
      event.currentTarget.value = "";
      return;
    }
    setFile(selected);
    setUploadKey(selected ? crypto.randomUUID() : null);
    setFieldError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (uploading) return;
    if (!file) {
      setFieldError("Choose a PDF, PNG, JPEG, or WebP file first.");
      return;
    }
    let target: AttachmentUploadTarget;
    if (projectId && !taskId) {
      target = { projectId };
    } else if (taskId && !projectId) {
      target = { taskId };
    } else {
      setSubmitError("Choose a project or task before uploading.");
      return;
    }

    setUploading(true);
    setFieldError(null);
    setSubmitError(null);
    setSuccess(null);
    const idempotencyKey = uploadKey ?? crypto.randomUUID();
    setUploadKey(idempotencyKey);
    try {
      const result = await uploadAttachment(
        organizationId,
        target,
        file,
        file.name,
        idempotencyKey
      );
      setFile(null);
      setUploadKey(null);
      setFieldError(null);
      if (inputRef.current) inputRef.current.value = "";
      setSuccess(result.replayed ? "This attachment is already uploaded and available." : "Attachment uploaded and available.");
      onUploadComplete?.(result.attachment);
    } catch (cause: unknown) {
      const message = cause instanceof ApiError
        ? cause.message
        : "Unable to upload the attachment. Check your connection and try again.";
      setUploadKey(cause instanceof ApiError && cause.status === 0 ? idempotencyKey : null);
      setSubmitError(message);
    } finally {
      setUploading(false);
    }
  }

  return (
    <section className="attachment-upload" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Add attachment</h3>
      <p id={`${id}-help`} className="muted">
        PDF, PNG, JPEG, or WebP. Maximum file size: 25 MB. The server checks file contents and security before making an attachment available.
      </p>
      <form className="attachment-upload-form" onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label htmlFor={`${id}-file`}>Choose a file</label>
          <input
            ref={inputRef}
            id={`${id}-file`}
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.webp"
            disabled={uploading}
            aria-invalid={fieldError ? "true" : "false"}
            aria-describedby={`${id}-help${fieldError ? ` ${id}-error` : ""}`}
            onChange={handleFileChange}
          />
        </div>
        {file && <p className="muted attachment-selected-file">Selected: {file.name}</p>}
        {fieldError && <p id={`${id}-error`} className="notice notice-error" role="alert">{fieldError}</p>}
        {submitError && <p className="notice notice-error" role="alert">{submitError}</p>}
        {success && <p className="notice notice-success" role="status" aria-live="polite">{success}</p>}
        {uploading && (
          <p className="notice" role="status" aria-live="polite">
            Uploading and checking the file. It will appear as available only after the server accepts it.
          </p>
        )}
        <button className="auth-submit workspace-submit" type="submit" disabled={uploading}>
          {uploading ? "Uploading…" : "Upload attachment"}
        </button>
      </form>
    </section>
  );
}
