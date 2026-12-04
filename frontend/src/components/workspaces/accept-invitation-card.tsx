"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ApiError, acceptInvitation } from "@/lib/api.mjs";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function AcceptInvitationCard() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const trimmed = token.trim();
    if (!TOKEN_PATTERN.test(trimmed)) {
      setFieldError("Enter the 43-character invitation token provided by your organization administrator.");
      setStatusMessage(null);
      return;
    }

    setSubmitting(true);
    setFieldError(null);
    setStatusMessage(null);
    try {
      const membership = await acceptInvitation(trimmed);
      setToken("");
      setStatusMessage({
        kind: "success",
        text: `Invitation accepted with role "${membership.role}". Opening organization workspace...`
      });
      router.push(`/workspace?organizationId=${encodeURIComponent(membership.organizationId)}`);
      router.refresh();
    } catch (error) {
      const message = error instanceof ApiError
        ? error.message
        : "Unable to accept invitation right now. Please try again.";
      setStatusMessage({ kind: "error", text: message });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="workspace-card" aria-labelledby="accept-invitation-title">
      <h3 id="accept-invitation-title">Accept an organization invitation</h3>
      <p className="muted">
        Paste an invitation token generated for your email address to join that organization.
      </p>
      <form className="workspace-form" onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label htmlFor="accept-invitation-token">Invitation token</label>
          <input
            id="accept-invitation-token"
            name="token"
            type="text"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            aria-invalid={fieldError ? "true" : "false"}
            aria-describedby={fieldError ? "accept-invitation-token-error" : undefined}
            autoComplete="off"
          />
          {fieldError && (
            <span className="field-error" id="accept-invitation-token-error" role="alert">
              {fieldError}
            </span>
          )}
        </div>
        {statusMessage && (
          <div
            className={statusMessage.kind === "error" ? "notice notice-error" : "notice notice-success"}
            role="status"
          >
            {statusMessage.text}
          </div>
        )}
        <div className="workspace-form-actions">
          <button className="auth-submit workspace-submit" type="submit" disabled={submitting}>
            {submitting ? "Accepting…" : "Accept invitation"}
          </button>
        </div>
      </form>
    </section>
  );
}
