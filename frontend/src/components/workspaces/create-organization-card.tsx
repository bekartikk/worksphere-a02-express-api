"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ApiError, createOrganization } from "@/lib/api.mjs";

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function toSuggestedSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function CreateOrganizationCard() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; slug?: string }>({});
  const [statusMessage, setStatusMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  function handleNameChange(value: string) {
    setName(value);
    if (!slugTouched) {
      setSlug(toSuggestedSlug(value));
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    const trimmedName = name.trim();
    const normalizedSlug = slug.trim().toLowerCase();
    const errors: { name?: string; slug?: string } = {};

    if (!trimmedName || trimmedName.length > 160) {
      errors.name = "Enter an organization name (1–160 characters).";
    }
    if (!normalizedSlug || normalizedSlug.length > 80 || !SLUG_PATTERN.test(normalizedSlug)) {
      errors.slug = "Use lowercase letters, numbers, and single hyphens (1–80 characters).";
    }

    if (errors.name || errors.slug) {
      setFieldErrors(errors);
      setStatusMessage(null);
      return;
    }

    setSubmitting(true);
    setFieldErrors({});
    setStatusMessage(null);
    try {
      const organization = await createOrganization({ name: trimmedName, slug: normalizedSlug });
      setName("");
      setSlug("");
      setSlugTouched(false);
      setStatusMessage({
        kind: "success",
        text: `Organization "${organization.name}" created. Opening workspace…`
      });
      router.push(`/workspace?organizationId=${encodeURIComponent(organization.id)}`);
      router.refresh();
    } catch (error) {
      const message = error instanceof ApiError
        ? error.code === "CONFLICT"
          ? "That organization slug is already taken. Choose a different slug."
          : error.message
        : "Unable to create organization right now. Please try again.";
      setStatusMessage({ kind: "error", text: message });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="workspace-card" aria-labelledby="create-organization-title">
      <h3 id="create-organization-title">Create an organization</h3>
      <p className="muted">
        Start a new WorkSphere organization as its initial Owner.
      </p>
      <form className="workspace-form" onSubmit={handleSubmit} noValidate>
        <div className="form-field">
          <label htmlFor="create-org-name">Organization name</label>
          <input
            id="create-org-name"
            name="name"
            type="text"
            value={name}
            maxLength={160}
            onChange={(event) => handleNameChange(event.target.value)}
            aria-invalid={fieldErrors.name ? "true" : "false"}
            aria-describedby={fieldErrors.name ? "create-org-name-error" : undefined}
          />
          {fieldErrors.name && (
            <span className="field-error" id="create-org-name-error" role="alert">
              {fieldErrors.name}
            </span>
          )}
        </div>
        <div className="form-field">
          <label htmlFor="create-org-slug">Organization slug</label>
          <input
            id="create-org-slug"
            name="slug"
            type="text"
            value={slug}
            maxLength={80}
            onChange={(event) => {
              setSlugTouched(true);
              setSlug(event.target.value);
            }}
            aria-invalid={fieldErrors.slug ? "true" : "false"}
            aria-describedby={fieldErrors.slug ? "create-org-slug-error" : undefined}
            autoComplete="off"
          />
          {fieldErrors.slug && (
            <span className="field-error" id="create-org-slug-error" role="alert">
              {fieldErrors.slug}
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
            {submitting ? "Creating…" : "Create organization"}
          </button>
        </div>
      </form>
    </section>
  );
}
