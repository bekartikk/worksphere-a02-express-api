"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  ApiError,
  addTeamMember,
  createTeam,
  listOrganizationMembers,
  listTeamMembers,
  listTeams,
  removeOrganizationMember,
  removeTeamMember,
  updateOrganizationMemberRole,
  updateTeamMemberRole,
  type OrganizationMemberRecord,
  type OrganizationRole,
  type OrganizationSummary,
  type TeamMemberRecord,
  type TeamRecord,
  type TeamRole
} from "@/lib/api.mjs";

export function MembersTeamsWorkspace({
  organization,
  currentUserId
}: Readonly<{
  organization: OrganizationSummary;
  currentUserId?: string;
}>) {
  const router = useRouter();
  const canManageTeams = ["owner", "admin", "manager"].includes(organization.role);
  const canManageOrgMembers = organization.role === "owner" || organization.role === "admin";

  const [members, setMembers] = useState<OrganizationMemberRecord[]>([]);
  const [membersNextOffset, setMembersNextOffset] = useState<number | null>(null);
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [teamsNextOffset, setTeamsNextOffset] = useState<number | null>(null);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const [teamMembers, setTeamMembers] = useState<TeamMemberRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadingTeamMembers, setLoadingTeamMembers] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  const [teamName, setTeamName] = useState("");
  const [teamDescription, setTeamDescription] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);

  const [addUserId, setAddUserId] = useState("");
  const [addRole, setAddRole] = useState<TeamRole>("member");
  const [addingMember, setAddingMember] = useState(false);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setStatusMessage(null);
    try {
      const [memberPage, teamPage] = await Promise.all([
        canManageTeams ? listOrganizationMembers(organization.id, { limit: 50, offset: 0 }) : Promise.resolve({ members: [], nextOffset: null }),
        listTeams(organization.id, { limit: 50, offset: 0 })
      ]);
      setMembers(memberPage.members);
      setMembersNextOffset(memberPage.nextOffset);
      if (memberPage.members[0]) setAddUserId(memberPage.members[0].id);
      setTeams(teamPage.teams);
      setTeamsNextOffset(teamPage.nextOffset);
      setSelectedTeamId((current) =>
        current && teamPage.teams.some((t) => t.id === current) ? current : teamPage.teams[0]?.id ?? null
      );
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Unable to load organization membership data."
      });
    } finally {
      setLoading(false);
    }
  }, [organization.id, canManageTeams]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const loadTeamRoster = useCallback(async (teamId: string) => {
    setLoadingTeamMembers(true);
    try {
      const page = await listTeamMembers(organization.id, teamId, { limit: 50, offset: 0 });
      setTeamMembers(page.members);
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Unable to load team members."
      });
    } finally {
      setLoadingTeamMembers(false);
    }
  }, [organization.id]);

  useEffect(() => {
    if (!selectedTeamId) {
      setTeamMembers([]);
      return;
    }
    void loadTeamRoster(selectedTeamId);
  }, [loadTeamRoster, selectedTeamId]);

  async function handleCreateTeam(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManageTeams || creatingTeam) return;
    const name = teamName.trim();
    if (!name || name.length > 120) {
      setStatusMessage({ kind: "error", text: "Team name must be between 1 and 120 characters." });
      return;
    }
    setCreatingTeam(true);
    setStatusMessage(null);
    try {
      const created = await createTeam(organization.id, {
        name,
        description: teamDescription.trim() || null
      });
      setTeams((current) => [created, ...current]);
      setSelectedTeamId(created.id);
      setTeamName("");
      setTeamDescription("");
      setStatusMessage({ kind: "success", text: `Team "${created.name}" created.` });
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not create team."
      });
    } finally {
      setCreatingTeam(false);
    }
  }

  async function handleAddTeamMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManageTeams || !selectedTeamId || !addUserId || addingMember) return;
    setAddingMember(true);
    setStatusMessage(null);
    try {
      const added = await addTeamMember(organization.id, selectedTeamId, {
        userId: addUserId,
        role: addRole
      });
      setTeamMembers((current) => [...current, added]);
      setStatusMessage({ kind: "success", text: "Member added to team." });
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not add team member."
      });
    } finally {
      setAddingMember(false);
    }
  }

  async function handleRoleChange(userId: string, role: TeamRole) {
    if (!canManageTeams || !selectedTeamId) return;
    try {
      const updated = await updateTeamMemberRole(organization.id, selectedTeamId, userId, role);
      setTeamMembers((current) => current.map((item) => (item.userId === userId ? updated : item)));
      setStatusMessage({ kind: "success", text: "Team member role updated." });
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not update team role."
      });
    }
  }

  async function handleRemoveTeamMember(userId: string) {
    if (!canManageTeams || !selectedTeamId) return;
    try {
      await removeTeamMember(organization.id, selectedTeamId, userId);
      setTeamMembers((current) => current.filter((item) => item.userId !== userId));
      setStatusMessage({ kind: "success", text: "Member removed from team." });
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not remove team member."
      });
    }
  }

  function canEditOrgMember(member: OrganizationMemberRecord): boolean {
    if (organization.role === "owner") return true;
    if (organization.role === "admin") return member.role === "manager" || member.role === "member";
    return false;
  }

  async function handleOrgRoleChange(userId: string, role: OrganizationRole) {
    if (!canManageOrgMembers) return;
    setStatusMessage(null);
    try {
      const updated = await updateOrganizationMemberRole(organization.id, userId, role);
      setMembers((current) =>
        current.map((item) => (item.id === userId ? { ...item, role: updated.role } : item))
      );
      setStatusMessage({ kind: "success", text: "Organization member role updated." });
      if (currentUserId && userId === currentUserId) {
        router.refresh();
      }
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not update organization member role."
      });
    }
  }

  async function handleRemoveOrgMember(userId: string) {
    const isSelf = Boolean(currentUserId && userId === currentUserId);
    if (!isSelf && !canManageOrgMembers) return;
    setStatusMessage(null);
    try {
      await removeOrganizationMember(organization.id, userId);
      if (isSelf) {
        router.push("/workspace");
        router.refresh();
        return;
      }
      setMembers((current) => current.filter((item) => item.id !== userId));
      if (selectedTeamId) void loadTeamRoster(selectedTeamId);
      setStatusMessage({ kind: "success", text: "Member removed from organization." });
    } catch (error) {
      setStatusMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not remove organization member."
      });
    }
  }

  const memberById = new Map(members.map((member) => [member.id, member]));
  const selectedTeam = teams.find((team) => team.id === selectedTeamId) ?? null;

  return (
    <div className="workspace-stack">
      <div className="workspace-heading-row">
        <div>
          <p className="eyebrow">MEMBERS &amp; TEAMS</p>
          <h1 id="workspace-title">{organization.name} directory</h1>
        </div>
        <button className="secondary-button" type="button" onClick={() => void refreshAll()}>
          Refresh
        </button>
      </div>

      {statusMessage && (
        <div className={statusMessage.kind === "error" ? "notice notice-error" : "notice notice-success"} role="status">
          {statusMessage.text}
        </div>
      )}

      {loading ? (
        <div className="notice" role="status">Loading directory…</div>
      ) : (
        <div className="workspace-split">
          <section className="workspace-card" aria-labelledby="org-members-heading">
            <h2 id="org-members-heading">Organization members</h2>
            {!canManageTeams ? (
              <div className="workspace-stack">
                <div className="notice" role="status">
                  Organization member roster listing requires Owner, Organization Admin, or Project Manager role. You can view teams on the right.
                </div>
                {currentUserId && (
                  <div>
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={() => void handleRemoveOrgMember(currentUserId)}
                    >
                      Leave organization
                    </button>
                  </div>
                )}
              </div>
            ) : members.length === 0 ? (
              <div className="notice" role="status">No organization members found.</div>
            ) : (
              <>
                <ul className="compact-list">
                  {members.map((member) => {
                    const isSelf = Boolean(currentUserId && member.id === currentUserId);
                    const editable = canEditOrgMember(member);
                    const assignableRoles: OrganizationRole[] = organization.role === "owner"
                      ? ["owner", "admin", "manager", "member"]
                      : ["manager", "member"];
                    return (
                      <li key={member.id} className="team-member-row">
                        <div>
                          <span><strong>{member.fullName}</strong></span>
                          <div>
                            <small>{member.role} · joined {new Date(member.joinedAt).toLocaleDateString()}</small>
                          </div>
                        </div>
                        {(editable || isSelf) && (
                          <div className="task-inline-controls">
                            {editable && (
                              <>
                                <label className="sr-only" htmlFor={`org-role-${member.id}`}>
                                  Role for {member.fullName}
                                </label>
                                <select
                                  id={`org-role-${member.id}`}
                                  value={member.role}
                                  onChange={(event) =>
                                    void handleOrgRoleChange(member.id, event.target.value as OrganizationRole)
                                  }
                                >
                                  {assignableRoles.map((r) => (
                                    <option key={r} value={r}>{r}</option>
                                  ))}
                                </select>
                              </>
                            )}
                            <button
                              className="secondary-button"
                              type="button"
                              onClick={() => void handleRemoveOrgMember(member.id)}
                            >
                              {isSelf ? "Leave" : "Remove"}
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {membersNextOffset !== null && (
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => void listOrganizationMembers(organization.id, { limit: 50, offset: membersNextOffset })
                      .then((page) => {
                        setMembers((current) => [...current, ...page.members]);
                        setMembersNextOffset(page.nextOffset);
                      })
                      .catch((error) => {
                        setStatusMessage({
                          kind: "error",
                          text: error instanceof ApiError ? error.message : "Could not load more members."
                        });
                      })}
                  >
                    Load more members
                  </button>
                )}
              </>
            )}

            {canManageTeams && (
              <div className="workspace-subsection">
                <h3>Create team</h3>
                <form className="workspace-form" onSubmit={handleCreateTeam} noValidate>
                  <div className="form-field">
                    <label htmlFor="team-name-input">Team name</label>
                    <input
                      id="team-name-input"
                      value={teamName}
                      onChange={(event) => setTeamName(event.target.value)}
                      maxLength={120}
                    />
                  </div>
                  <div className="form-field">
                    <label htmlFor="team-description-input">Description (optional)</label>
                    <input
                      id="team-description-input"
                      value={teamDescription}
                      onChange={(event) => setTeamDescription(event.target.value)}
                      maxLength={4000}
                    />
                  </div>
                  <button className="auth-submit workspace-submit" type="submit" disabled={creatingTeam}>
                    {creatingTeam ? "Creating…" : "Create team"}
                  </button>
                </form>
              </div>
            )}
          </section>

          <section className="workspace-card" aria-labelledby="teams-list-heading">
            <h2 id="teams-list-heading">Teams ({teams.length})</h2>
            {teams.length === 0 ? (
              <div className="notice" role="status">No teams have been created in {organization.name} yet.</div>
            ) : (
              <>
                <ul className="resource-list">
                  {teams.map((team) => (
                    <li key={team.id} className={team.id === selectedTeamId ? "resource-item resource-item-active" : "resource-item"}>
                      <button
                        type="button"
                        className="resource-select-button"
                        aria-pressed={team.id === selectedTeamId}
                        onClick={() => setSelectedTeamId(team.id)}
                      >
                        <strong>{team.name}</strong>
                        <small>{team.description || "No description"}</small>
                      </button>
                    </li>
                  ))}
                </ul>
                {teamsNextOffset !== null && (
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => void listTeams(organization.id, { limit: 50, offset: teamsNextOffset })
                      .then((page) => {
                        setTeams((current) => [...current, ...page.teams]);
                        setTeamsNextOffset(page.nextOffset);
                      })
                      .catch((error) => {
                        setStatusMessage({
                          kind: "error",
                          text: error instanceof ApiError ? error.message : "Could not load more teams."
                        });
                      })}
                  >
                    Load more teams
                  </button>
                )}
              </>
            )}

            {selectedTeam && (
              <div className="workspace-subsection">
                <h3>{selectedTeam.name} members</h3>
                {loadingTeamMembers ? (
                  <p className="muted">Loading team members…</p>
                ) : teamMembers.length === 0 ? (
                  <p className="muted">No members assigned to this team yet.</p>
                ) : (
                  <ul className="compact-list">
                    {teamMembers.map((member) => (
                      <li key={member.userId} className="team-member-row">
                        <span>{memberById.get(member.userId)?.fullName ?? member.userId}</span>
                        {canManageTeams ? (
                          <div className="task-inline-controls">
                            <label className="sr-only" htmlFor={`team-role-${member.userId}`}>Team role</label>
                            <select
                              id={`team-role-${member.userId}`}
                              value={member.role}
                              onChange={(event) => void handleRoleChange(member.userId, event.target.value as TeamRole)}
                            >
                              <option value="member">member</option>
                              <option value="lead">lead</option>
                            </select>
                            <button
                              className="secondary-button"
                              type="button"
                              onClick={() => void handleRemoveTeamMember(member.userId)}
                            >
                              Remove
                            </button>
                          </div>
                        ) : (
                          <small>{member.role}</small>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                {canManageTeams && members.length > 0 && (
                  <form className="inline-form" onSubmit={handleAddTeamMember} noValidate>
                    <div className="form-field">
                      <label htmlFor="add-team-member-user">Organization member</label>
                      <select
                        id="add-team-member-user"
                        value={addUserId}
                        onChange={(event) => setAddUserId(event.target.value)}
                      >
                        {members.map((member) => (
                          <option key={member.id} value={member.id}>
                            {member.fullName} ({member.role})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-field">
                      <label htmlFor="add-team-member-role">Team role</label>
                      <select
                        id="add-team-member-role"
                        value={addRole}
                        onChange={(event) => setAddRole(event.target.value as TeamRole)}
                      >
                        <option value="member">member</option>
                        <option value="lead">lead</option>
                      </select>
                    </div>
                    <button className="secondary-button" type="submit" disabled={addingMember}>
                      {addingMember ? "Adding…" : "Add to team"}
                    </button>
                  </form>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
