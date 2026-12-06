"use client";

import { useState, useCallback } from "react";
import { ApiError, downloadAttachment } from "@/lib/api.mjs";

export function AttachmentDownloadButton({
  organizationId,
  attachmentId,
  filename
}: Readonly<{
  organizationId: string;
  attachmentId: string;
  filename: string;
}>) {
  const [downloading, setDownloading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleDownload = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    setMessage(null);
    setError(null);
    try {
      const { blob } = await downloadAttachment(organizationId, attachmentId);
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      setMessage(`Download started for ${filename}.`);
    } catch (cause: unknown) {
      setError(cause instanceof ApiError
        ? cause.message
        : "Unable to download this attachment. Check your connection and try again.");
    } finally {
      setDownloading(false);
    }
  }, [organizationId, attachmentId, filename, downloading]);

  return (
    <div className="attachment-download-control">
      <button
        type="button"
        className="secondary-button"
        onClick={() => void handleDownload()}
        disabled={downloading}
        aria-label={`Download ${filename}`}
      >
        {downloading ? "Downloading…" : "Download"}
      </button>
      {message && <span className="sr-only" role="status" aria-live="polite">{message}</span>}
      {error && <span className="attachment-inline-error" role="alert">{error}</span>}
    </div>
  );
}
