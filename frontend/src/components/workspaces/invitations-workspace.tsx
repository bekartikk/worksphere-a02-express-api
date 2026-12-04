"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  createInvitation,
  listInvitations,
  revokeInvitation,
  type InvitationRecord,
  type InvitationStatus,
  type OrganizationRole,
  type OrganizationSummary
} from "@/lib/api.mjs";
import { AcceptInvitationCard } from "./accept-invitation-card";

export function InvitationsWorkspace({
  organization
}: Readonly<{
  organization: OrganizationSummary;
}>) {
  const canManage = ["owner", "admin"].includes(organization.role);
  const allowedRoles: OrganizationRole[] = organization.role === "owner"
    ? ["member", "manager", "admin", "owner"]
    : ["member", "manager"];

  const [invitations, setInvitations] = useState<InvitationRecord[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [statusFilter, setStatusFilter] = useState<"" | InvitationStatus>("");
  const [loading, setLoading] = useState(canManage);
  const [statusMessage, setStatusMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<OrganizationRole>("member");
  const [creating, setCreating] = useState(false);
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const refreshInvitations = useCallback(async (filter: "" | InvitationStatus = statusFilter) => {
    if (!canManage) return;
    setLoading(true);
    setStatusMessage(null);
    try {
      const page = await listInvitations(organization.id, {
        limit: 50,
        offset: 0,
        ...(filter ? { status: filter } : {})
      });
      setInvitations(page.invitations);
      setNextOffset(page.nextOffset);
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Unable to load invitations."
      });
    } finally {
      setLoading(false);
    }
  }, [organization.id, canManage, statusFilter]);

  useEffect(() => {
    void refreshInvitations(statusFilter);
  }, [refreshInvitations, statusFilter]);

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || creating) return;
    const email = inviteEmail.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
      setStatusMessage({ kind: "error", text: "Enter a valid invitee email address." });
      return;
    }
    setCreating(true);
    setStatusMessage(null);
    setIssuedToken(null);
    try {
      const result = await createInvitation(organization.id, { email, role: inviteRole });
      setIssuedToken(result.acceptanceToken);
      setInviteEmail("");
      setStatusMessage({
        kind: "success",
        text: `Invitation created for ${result.invitation.email}. Share the one-time acceptance token below.`
      });
      await refreshInvitations(statusFilter);
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not create invitation."
      });
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(invitationId: string) {
    if (!canManage || revokingId) return;
    setRevokingId(invitationId);
    setStatusMessage(null);
    try {
      const updated = await revokeInvitation(organization.id, invitationId);
      setInvitations((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      setStatusMessage({ kind: "success", text: `Invitation for ${updated.email} revoked.` });
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not revoke invitation."
      });
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <div className="workspace-stack">
      <div className="workspace-heading-row">
        <div>
          <p className="eyebrow">INVITATIONS</p>
          <h1 id="workspace-title">{organization.name} invitations</h1>
        </div>
        {canManage && (
          <div className="workspace-controls-row">
            <label htmlFor="invitation-status-filter">Filter</label>
            <select
              id="invitation-status-filter"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as "" | InvitationStatus)}
            >
              <option value="">All statuses</option>
              <option value="pending">Pending</option>
              <option value="accepted">Accepted</option>
              <option value="revoked">Revoked</option>
              <option value="expired">Expired</option>
            </select>
          </div>
        )}
      </div>

      {statusMessage && (
        <div className={statusMessage.kind === "error" ? "notice notice-error" : "notice notice-success"} role="status">
          {statusMessage.text}
        </div>
      )}

      {canManage ? (
        <>
          <section className="workspace-card" aria-labelledby="create-invitation-heading">
            <h2 id="create-invitation-heading">Send organization invitation</h2>
            <p className="muted">
              Email delivery is not enabled yet; copy the one-time acceptance token returned below so the invitee can redeem it after signing in with that email.
            </p>
            <form className="workspace-form" onSubmit={handleCreate} noValidate>
              <div className="workspace-form-grid">
                <div className="form-field">
                  <label htmlFor="invite-email-input">Invitee email</label>
                  <input
                    id="invite-email-input"
                    type="email"
                    value={inviteEmail}
                    onChange={(event) => setInviteEmail(event.target.value)}
                    maxLength={320}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="invite-role-select">Organization role</label>
                  <select
                    id="invite-role-select"
                    value={inviteRole}
                    onChange={(event) => setInviteRole(event.target.value as OrganizationRole)}
                  >
                    {allowedRoles.map((roleOption) => (
                      <option key={roleOption} value={roleOption}>{roleOption}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="workspace-form-actions">
                <button className="auth-submit workspace-submit" type="submit" disabled={creating}>
                  {creating ? "Creating…" : "Create invitation"}
                </button>
              </div>
            </form>

            {issuedToken && (
              <div className="notice notice-success" role="status">
                <strong>One-time acceptance token:</strong>{" "}
                <code className="token-code">{issuedToken}</code>
              </div>
            )}
          </section>

          <section className="workspace-card" aria-labelledby="invitations-list-heading">
            <h2 id="invitations-list-heading">Issued invitations</h2>
            {loading ? (
              <div className="notice" role="status">Loading invitations…</div>
            ) : invitations.length === 0 ? (
              <div className="notice" role="status">No invitations match this filter.</div>
            ) : (
              <>
                <ul className="compact-list">
                  {invitations.map((invitation) => (
                    <li key={invitation.id} className="team-member-row">
                      <span>
                        <strong>{invitation.email}</strong> ({invitation.role}) ·{" "}
                        <small>{invitation.status} · expires {new Date(invitation.expiresAt).toLocaleDateString()}</small>
                      </span>
                      {invitation.status === "pending" && (
                        <button
                          className="secondary-button"
                          type="button"
                          disabled={revokingId === invitation.id}
                          onClick={() => void handleRevoke(invitation.id)}
                        >
                          {revokingId === invitation.id ? "Revoking…" : "Revoke"}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
                {nextOffset !== null && (
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => void listInvitations(organization.id, {
                      limit: 50,
                      offset: nextOffset,
                      ...(statusFilter ? { status: statusFilter } : {})
                    }).then((page) => {
                      setInvitations((current) => [...current, ...page.invitations]);
                      setNextOffset(page.nextOffset);
                    })}
                  >
                    Load more invitations
                  </button>
                )}
              </>
            )}
          </section>
        </>
      ) : (
        <div className="notice" role="status">
          Invitation management is limited to organization Owners and Admins.
        </div>
      )}

      <AcceptInvitationCard />
    </div>
  );
}
