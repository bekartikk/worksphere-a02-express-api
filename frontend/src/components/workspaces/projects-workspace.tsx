"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  createMilestone,
  createProject,
  getProject,
  listMilestones,
  listProjects,
  updateProject,
  type MilestoneRecord,
  type OrganizationSummary,
  type ProjectRecord
} from "@/lib/api.mjs";
import { AttachmentList } from "@/components/workspaces/attachment-list";
import { AttachmentUpload } from "@/components/workspaces/attachment-upload";

export function ProjectsWorkspace({
  organization
}: Readonly<{
  organization: OrganizationSummary;
}>) {
  const canManage = ["owner", "admin", "manager"].includes(organization.role);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<ProjectRecord | null>(null);
  const [milestones, setMilestones] = useState<MilestoneRecord[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editMessage, setEditMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const [milestoneName, setMilestoneName] = useState("");
  const [milestoneDueDate, setMilestoneDueDate] = useState("");
  const [milestoneError, setMilestoneError] = useState<string | null>(null);
  const [creatingMilestone, setCreatingMilestone] = useState(false);
  const [attachmentRefreshToken, setAttachmentRefreshToken] = useState(0);

  const refreshProjects = useCallback(async (preferredId?: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const items = await listProjects(organization.id, { limit: 100 });
      setProjects(items);
      const nextId = preferredId && items.some((p) => p.id === preferredId)
        ? preferredId
        : items[0]?.id ?? null;
      setSelectedId(nextId);
    } catch (error) {
      setLoadError(error instanceof ApiError ? error.message : "Unable to load projects.");
      setProjects([]);
      setSelectedId(null);
    } finally {
      setLoading(false);
    }
  }, [organization.id]);

  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  useEffect(() => {
    if (!selectedId) {
      setSelectedProject(null);
      setMilestones([]);
      return;
    }
    let cancelled = false;
    async function loadDetail(projectId: string) {
      setDetailLoading(true);
      setEditMessage(null);
      try {
        const [project, ms] = await Promise.all([
          getProject(organization.id, projectId),
          listMilestones(organization.id, projectId, { limit: 100 })
        ]);
        if (cancelled) return;
        setSelectedProject(project);
        setEditName(project.name);
        setEditDescription(project.description ?? "");
        setMilestones(ms);
      } catch (error) {
        if (cancelled) return;
        setEditMessage({
          kind: "error",
          text: error instanceof ApiError ? error.message : "Unable to load project details."
        });
      } finally {
        if (!cancelled) setDetailLoading(false);
      }
    }
    void loadDetail(selectedId);
    return () => {
      cancelled = true;
    };
  }, [organization.id, selectedId]);

  async function handleCreateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || creating) return;
    const name = newName.trim();
    if (!name || name.length > 160) {
      setCreateError("Project name must be between 1 and 160 characters.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createProject(organization.id, {
        name,
        description: newDescription.trim() || null
      });
      setNewName("");
      setNewDescription("");
      await refreshProjects(created.id);
    } catch (error) {
      setCreateError(error instanceof ApiError ? error.message : "Could not create project.");
    } finally {
      setCreating(false);
    }
  }

  async function handleSaveProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || !selectedProject || savingEdit) return;
    const name = editName.trim();
    if (!name || name.length > 160) {
      setEditMessage({ kind: "error", text: "Project name must be between 1 and 160 characters." });
      return;
    }
    setSavingEdit(true);
    setEditMessage(null);
    try {
      const updated = await updateProject(organization.id, selectedProject.id, {
        name,
        description: editDescription.trim() || null
      });
      setSelectedProject(updated);
      setProjects((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      setEditMessage({ kind: "success", text: "Project details updated." });
    } catch (error) {
      setEditMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not update project."
      });
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleToggleArchive() {
    if (!canManage || !selectedProject || savingEdit) return;
    setSavingEdit(true);
    setEditMessage(null);
    try {
      const archived = selectedProject.status === "active";
      const updated = await updateProject(organization.id, selectedProject.id, { archived });
      setSelectedProject(updated);
      await refreshProjects(archived ? undefined : updated.id);
      setEditMessage({
        kind: "success",
        text: archived ? "Project archived." : "Project restored."
      });
    } catch (error) {
      setEditMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not change project status."
      });
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleCreateMilestone(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || !selectedProject || creatingMilestone) return;
    const name = milestoneName.trim();
    if (!name || name.length > 160) {
      setMilestoneError("Milestone name must be between 1 and 160 characters.");
      return;
    }
    setCreatingMilestone(true);
    setMilestoneError(null);
    try {
      const created = await createMilestone(organization.id, selectedProject.id, {
        name,
        dueDate: milestoneDueDate || null
      });
      setMilestones((current) => [...current, created]);
      setMilestoneName("");
      setMilestoneDueDate("");
    } catch (error) {
      setMilestoneError(error instanceof ApiError ? error.message : "Could not create milestone.");
    } finally {
      setCreatingMilestone(false);
    }
  }

  return (
    <div className="workspace-stack">
      <div className="workspace-heading-row">
        <div>
          <p className="eyebrow">PROJECTS</p>
          <h1 id="workspace-title">{organization.name} projects</h1>
        </div>
        <button className="secondary-button" type="button" onClick={() => void refreshProjects(selectedId ?? undefined)}>
          Refresh
        </button>
      </div>

      {canManage && (
        <section className="workspace-card" aria-labelledby="create-project-heading">
          <h2 id="create-project-heading">Create project</h2>
          <form className="workspace-form" onSubmit={handleCreateProject} noValidate>
            <div className="workspace-form-grid">
              <div className="form-field">
                <label htmlFor="project-name-input">Project name</label>
                <input
                  id="project-name-input"
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  maxLength={160}
                  aria-invalid={createError ? "true" : "false"}
                  aria-describedby={createError ? "create-project-error" : undefined}
                />
              </div>
              <div className="form-field">
                <label htmlFor="project-desc-input">Description (optional)</label>
                <input
                  id="project-desc-input"
                  value={newDescription}
                  onChange={(event) => setNewDescription(event.target.value)}
                  maxLength={12000}
                />
              </div>
            </div>
            {createError && (
              <div className="field-error" id="create-project-error" role="alert">
                {createError}
              </div>
            )}
            <div className="workspace-form-actions">
              <button className="auth-submit workspace-submit" type="submit" disabled={creating}>
                {creating ? "Creating…" : "Create project"}
              </button>
            </div>
          </form>
        </section>
      )}

      {loading ? (
        <div className="notice" role="status">Loading projects…</div>
      ) : loadError ? (
        <div className="notice notice-error" role="alert">{loadError}</div>
      ) : projects.length === 0 ? (
        <div className="notice" role="status">
          No active projects found in {organization.name}. {canManage ? "Create the first project above." : "Ask a project manager to create a project."}
        </div>
      ) : (
        <div className="workspace-split">
          <section className="workspace-card" aria-labelledby="projects-list-heading">
            <h2 id="projects-list-heading">Active projects ({projects.length})</h2>
            <ul className="resource-list">
              {projects.map((project) => (
                <li key={project.id} className={project.id === selectedId ? "resource-item resource-item-active" : "resource-item"}>
                  <button
                    type="button"
                    className="resource-select-button"
                    aria-pressed={project.id === selectedId}
                    onClick={() => setSelectedId(project.id)}
                  >
                    <strong>{project.name}</strong>
                    <small>{project.description || "No description"} · {project.status}</small>
                  </button>
                  <Link
                    className="text-link"
                    href={`/workspace/tasks?organizationId=${encodeURIComponent(organization.id)}&projectId=${encodeURIComponent(project.id)}`}
                  >
                    Tasks
                  </Link>
                </li>
              ))}
            </ul>
          </section>

          <section className="workspace-card" aria-labelledby="project-detail-heading">
            <h2 id="project-detail-heading">Project detail</h2>
            {detailLoading ? (
              <div className="notice" role="status">Loading project detail…</div>
            ) : !selectedProject ? (
              <div className="notice" role="status">Select a project to view details.</div>
            ) : (
              <>
                <p className="muted">
                  Status: <strong className="status-pill">{selectedProject.status}</strong> · Updated{" "}
                  {new Date(selectedProject.updatedAt).toLocaleDateString()}
                </p>

                {canManage ? (
                  <form className="workspace-form" onSubmit={handleSaveProject} noValidate>
                    <div className="form-field">
                      <label htmlFor="edit-project-name">Project name</label>
                      <input
                        id="edit-project-name"
                        value={editName}
                        onChange={(event) => setEditName(event.target.value)}
                        maxLength={160}
                      />
                    </div>
                    <div className="form-field">
                      <label htmlFor="edit-project-description">Description</label>
                      <input
                        id="edit-project-description"
                        value={editDescription}
                        onChange={(event) => setEditDescription(event.target.value)}
                        maxLength={12000}
                      />
                    </div>
                    {editMessage && (
                      <div
                        className={editMessage.kind === "error" ? "notice notice-error" : "notice notice-success"}
                        role="status"
                      >
                        {editMessage.text}
                      </div>
                    )}
                    <div className="workspace-form-actions">
                      <button className="auth-submit workspace-submit" type="submit" disabled={savingEdit}>
                        {savingEdit ? "Saving…" : "Save changes"}
                      </button>
                      <button className="secondary-button" type="button" disabled={savingEdit} onClick={handleToggleArchive}>
                        {selectedProject.status === "active" ? "Archive project" : "Restore project"}
                      </button>
                    </div>
                  </form>
                ) : (
                  <p>{selectedProject.description || "No description provided."}</p>
                )}

                <div className="workspace-subsection">
                  <h3>Milestones ({milestones.length})</h3>
                  {milestones.length === 0 ? (
                    <p className="muted">No milestones yet.</p>
                  ) : (
                    <ul className="compact-list">
                      {milestones.map((milestone) => (
                        <li key={milestone.id}>
                          <span>{milestone.name}</span>
                          <small>{milestone.dueDate ? `Due ${milestone.dueDate}` : "No due date"}</small>
                        </li>
                      ))}
                    </ul>
                  )}

                  {canManage && selectedProject.status === "active" && (
                    <form className="inline-form" onSubmit={handleCreateMilestone} noValidate>
                      <div className="form-field">
                        <label htmlFor="milestone-name-input">New milestone</label>
                        <input
                          id="milestone-name-input"
                          value={milestoneName}
                          onChange={(event) => setMilestoneName(event.target.value)}
                          maxLength={160}
                        />
                      </div>
                      <div className="form-field">
                        <label htmlFor="milestone-due-input">Due date (optional)</label>
                        <input
                          id="milestone-due-input"
                          type="date"
                          value={milestoneDueDate}
                          onChange={(event) => setMilestoneDueDate(event.target.value)}
                        />
                      </div>
                      <button className="secondary-button" type="submit" disabled={creatingMilestone}>
                        {creatingMilestone ? "Adding…" : "Add milestone"}
                      </button>
                      {milestoneError && <span className="field-error" role="alert">{milestoneError}</span>}
                    </form>
                  )}
                </div>

                <AttachmentList
                  organizationId={organization.id}
                  projectId={selectedProject.id}
                  refreshToken={attachmentRefreshToken}
                />
                {canManage && selectedProject.status === "active" && (
                  <AttachmentUpload
                    organizationId={organization.id}
                    projectId={selectedProject.id}
                    onUploadComplete={() => setAttachmentRefreshToken((current) => current + 1)}
                  />
                )}
                {canManage && selectedProject.status === "archived" && (
                  <p className="muted" role="status">Uploads are unavailable while this project is archived.</p>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
