"use client";

import { useEffect, useId, useState } from "react";
import {
  ApiError,
  listProjectAttachments,
  listTaskAttachments,
  type AttachmentRecord
} from "@/lib/api.mjs";
import { AttachmentDownloadButton } from "@/components/workspaces/attachment-download";

const PAGE_SIZE = 25;

function formatSize(byteSize: number | null) {
  if (byteSize === null) return null;
  if (byteSize < 1024) return `${byteSize} B`;
  if (byteSize < 1024 * 1024) return `${Math.max(1, Math.round(byteSize / 1024))} KB`;
  return `${(byteSize / (1024 * 1024)).toFixed(1)} MB`;
}

function stateLabel(state: AttachmentRecord["state"]) {
  switch (state) {
    case "available": return "Available";
    case "pending": return "Being checked";
    case "rejected": return "Rejected by security scan";
    case "deleted": return "Deleted";
    case "failed": return "Upload failed";
  }
}

export function AttachmentList({
  organizationId,
  projectId,
  taskId,
  refreshToken = 0
}: Readonly<{
  organizationId: string;
  projectId?: string;
  taskId?: string;
  refreshToken?: number;
}>) {
  const headingId = useId().replaceAll(":", "");
  const [attachments, setAttachments] = useState<AttachmentRecord[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setAttachments([]);
    setNextOffset(null);
    setError(null);
    setLoading(true);
    if (Boolean(projectId) === Boolean(taskId)) {
      setError("Select a project or task to view its attachments.");
      setLoading(false);
      return () => { active = false; };
    }
    const load = taskId
      ? listTaskAttachments(organizationId, taskId, { limit: PAGE_SIZE, offset: 0 })
      : listProjectAttachments(organizationId, projectId!, { limit: PAGE_SIZE, offset: 0 });
    void load.then((page) => {
      if (!active) return;
      setAttachments(page.attachments);
      setNextOffset(page.nextOffset);
    }).catch((cause: unknown) => {
      if (!active) return;
      setError(cause instanceof ApiError ? cause.message : "Unable to load attachments. Try again.");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [organizationId, projectId, taskId, refreshToken]);

  async function handleLoadMore() {
    if (nextOffset === null || loadingMore || Boolean(projectId) === Boolean(taskId)) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = taskId
        ? await listTaskAttachments(organizationId, taskId, { limit: PAGE_SIZE, offset: nextOffset })
        : await listProjectAttachments(organizationId, projectId!, { limit: PAGE_SIZE, offset: nextOffset });
      setAttachments((current) => [...current, ...page.attachments]);
      setNextOffset(page.nextOffset);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Unable to load more attachments. Try again.");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="workspace-subsection attachment-section" aria-labelledby={`${headingId}-title`}>
      <h3 id={`${headingId}-title`}>{taskId ? "Task attachments" : "Project attachments"}</h3>
      {error && <p className="notice notice-error" role="alert">{error}</p>}
      {loading && <p className="muted" role="status" aria-live="polite">Loading attachments…</p>}
      {!loading && !error && attachments.length === 0 && (
        <p className="muted" role="status">No attachments yet.</p>
      )}
      {attachments.length > 0 && (
        <ul className="attachment-list" aria-label="Attachments">
          {attachments.map((attachment) => (
            <li className="attachment-item" key={attachment.id}>
              <div className="attachment-info">
                <strong className="attachment-filename">{attachment.filename}</strong>
                <span className="muted">
                  {attachment.mediaType ?? "Type not available"}
                  {formatSize(attachment.byteSize) ? ` · ${formatSize(attachment.byteSize)}` : ""}
                </span>
                <small>{new Date(attachment.createdAt).toLocaleDateString()}</small>
                {attachment.state !== "available" && (
                  <span className="attachment-state">{stateLabel(attachment.state)}</span>
                )}
              </div>
              {attachment.state === "available" && (
                <AttachmentDownloadButton
                  organizationId={organizationId}
                  attachmentId={attachment.id}
                  filename={attachment.filename}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {nextOffset !== null && (
        <button type="button" className="secondary-button" onClick={() => void handleLoadMore()} disabled={loadingMore}>
          {loadingMore ? "Loading more…" : "Load more attachments"}
        </button>
      )}
    </section>
  );
}
