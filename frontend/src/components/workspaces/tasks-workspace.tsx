"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ApiError,
  addTaskComment,
  createTask,
  listOrganizationMembers,
  listProjects,
  listTaskActivity,
  listTaskComments,
  listTasks,
  updateTask,
  type OrganizationMemberRecord,
  type OrganizationSummary,
  type ProjectRecord,
  type TaskActivityRecord,
  type TaskCommentRecord,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus
} from "@/lib/api.mjs";
import { AttachmentUpload } from "@/components/workspaces/attachment-upload";
import { AttachmentList } from "@/components/workspaces/attachment-list";

const STATUS_OPTIONS: TaskStatus[] = ["todo", "in_progress", "blocked", "done"];
const PRIORITY_OPTIONS: TaskPriority[] = ["low", "normal", "high", "urgent"];

export function TasksWorkspace({
  organization,
  currentUserId,
  initialProjectId
}: Readonly<{
  organization: OrganizationSummary;
  currentUserId: string;
  initialProjectId?: string;
}>) {
  const canManage = ["owner", "admin", "manager"].includes(organization.role);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [members, setMembers] = useState<OrganizationMemberRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProjectId ?? "");
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [onlyMine, setOnlyMine] = useState(!canManage);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newStatus, setNewStatus] = useState<TaskStatus>("todo");
  const [newPriority, setNewPriority] = useState<TaskPriority>("normal");
  const [newAssigneeId, setNewAssigneeId] = useState("");
  const [newDueDate, setNewDueDate] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [attachmentRefreshToken, setAttachmentRefreshToken] = useState(0);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskMessage, setTaskMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);

  const [comments, setComments] = useState<TaskCommentRecord[]>([]);
  const [commentsCursor, setCommentsCursor] = useState<string | null>(null);
  const [activity, setActivity] = useState<TaskActivityRecord[]>([]);
  const [activityCursor, setActivityCursor] = useState<string | null>(null);
  const [commentBody, setCommentBody] = useState("");
  const [postingComment, setPostingComment] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function loadInitial() {
      setLoadingProjects(true);
      setErrorBanner(null);
      try {
        const [projectList, memberResult] = await Promise.all([
          listProjects(organization.id, { limit: 100 }),
          canManage ? listOrganizationMembers(organization.id, { limit: 100 }) : Promise.resolve({ members: [], nextOffset: null })
        ]);
        if (cancelled) return;
        setProjects(projectList);
        setMembers(memberResult.members);
        const preferred = initialProjectId && projectList.some((p) => p.id === initialProjectId)
          ? initialProjectId
          : projectList[0]?.id ?? "";
        setSelectedProjectId(preferred);
      } catch (error) {
        if (cancelled) return;
        setErrorBanner(error instanceof ApiError ? error.message : "Unable to load organization projects.");
      } finally {
        if (!cancelled) setLoadingProjects(false);
      }
    }
    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, [organization.id, canManage, initialProjectId]);

  const refreshTasks = useCallback(async (projectId: string) => {
    if (!projectId) {
      setTasks([]);
      setSelectedTaskId(null);
      return;
    }
    setLoadingTasks(true);
    setErrorBanner(null);
    try {
      const items = await listTasks(organization.id, projectId, { limit: 100 });
      setTasks(items);
      setSelectedTaskId((current) =>
        current && items.some((task) => task.id === current) ? current : items[0]?.id ?? null
      );
    } catch (error) {
      setErrorBanner(error instanceof ApiError ? error.message : "Unable to load tasks.");
      setTasks([]);
    } finally {
      setLoadingTasks(false);
    }
  }, [organization.id]);

  useEffect(() => {
    void refreshTasks(selectedProjectId);
  }, [refreshTasks, selectedProjectId]);

  useEffect(() => {
    if (!selectedTaskId) {
      setComments([]);
      setActivity([]);
      setCommentsCursor(null);
      setActivityCursor(null);
      return;
    }
    let cancelled = false;
    async function loadThread(taskId: string) {
      try {
        const [cRes, aRes] = await Promise.all([
          listTaskComments(organization.id, taskId, { limit: 20 }),
          listTaskActivity(organization.id, taskId, { limit: 20 })
        ]);
        if (cancelled) return;
        setComments(cRes.comments);
        setCommentsCursor(cRes.nextCursor);
        setActivity(aRes.activity);
        setActivityCursor(aRes.nextCursor);
      } catch {
        // Non-fatal: thread panel will show empty state cleanly
      }
    }
    void loadThread(selectedTaskId);
    return () => {
      cancelled = true;
    };
  }, [organization.id, selectedTaskId]);

  async function handleCreateTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || !selectedProjectId || creating) return;
    const title = newTitle.trim();
    if (!title || title.length > 240) {
      setCreateError("Task title must be between 1 and 240 characters.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    setTaskMessage(null);
    try {
      const created = await createTask(organization.id, selectedProjectId, {
        title,
        description: newDescription.trim() || null,
        status: newStatus,
        priority: newPriority,
        assigneeUserId: newAssigneeId || null,
        dueDate: newDueDate || null
      });
      setTasks((current) => [...current, created]);
      setSelectedTaskId(created.id);
      setNewTitle("");
      setNewDescription("");
      setNewStatus("todo");
      setNewPriority("normal");
      setNewAssigneeId("");
      setNewDueDate("");
      setTaskMessage({ kind: "success", text: `Task "${created.title}" created.` });
    } catch (error) {
      setCreateError(error instanceof ApiError ? error.message : "Could not create task.");
    } finally {
      setCreating(false);
    }
  }

  async function handlePatchTask(
    task: TaskRecord,
    patch: { status?: TaskStatus; priority?: TaskPriority; assigneeUserId?: string | null }
  ) {
    if (updatingTaskId) return;
    setUpdatingTaskId(task.id);
    setTaskMessage(null);
    try {
      const updated = await updateTask(organization.id, task.id, {
        expectedVersion: task.version,
        ...patch
      });
      setTasks((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      setTaskMessage({ kind: "success", text: `Updated "${updated.title}" (v${updated.version}).` });
    } catch (error) {
      if (error instanceof ApiError && error.code === "TASK_VERSION_CONFLICT") {
        setTaskMessage({ kind: "error", text: `${error.message} Refreshing latest version…` });
        await refreshTasks(selectedProjectId);
      } else {
        setTaskMessage({
          kind: "error",
          text: error instanceof ApiError ? error.message : "Could not update task."
        });
      }
    } finally {
      setUpdatingTaskId(null);
    }
  }

  async function handleAddComment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedTaskId || postingComment) return;
    const body = commentBody.trim();
    if (!body || body.length > 10000) return;
    setPostingComment(true);
    try {
      const created = await addTaskComment(organization.id, selectedTaskId, body);
      setComments((current) => [created, ...current]);
      setCommentBody("");
    } catch (error) {
      setTaskMessage({
        kind: "error",
        text: error instanceof ApiError ? error.message : "Could not post comment."
      });
    } finally {
      setPostingComment(false);
    }
  }

  const memberNameById = new Map(members.map((member) => [member.id, `${member.fullName} (${member.role})`]));
  const visibleTasks = onlyMine ? tasks.filter((task) => task.assigneeUserId === currentUserId) : tasks;
  const selectedTask = visibleTasks.find((task) => task.id === selectedTaskId) ?? null;

  return (
    <div className="workspace-stack">
      <div className="workspace-heading-row">
        <div>
          <p className="eyebrow">{canManage ? "TASKS" : "MY TASKS"}</p>
          <h1 id="workspace-title">{organization.name} tasks</h1>
        </div>
        <div className="workspace-controls-row">
          <label htmlFor="tasks-project-select">Project</label>
          <select
            id="tasks-project-select"
            value={selectedProjectId}
            onChange={(event) => setSelectedProjectId(event.target.value)}
            disabled={loadingProjects || projects.length === 0}
          >
            {projects.length === 0 ? (
              <option value="">No active projects</option>
            ) : (
              projects.map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))
            )}
          </select>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={onlyMine}
              onChange={(event) => setOnlyMine(event.target.checked)}
            />
            <span>Assigned to me</span>
          </label>
        </div>
      </div>

      {errorBanner && <div className="notice notice-error" role="alert">{errorBanner}</div>}
      {taskMessage && (
        <div className={taskMessage.kind === "error" ? "notice notice-error" : "notice notice-success"} role="status">
          {taskMessage.text}
        </div>
      )}

      {canManage && selectedProjectId && (
        <section className="workspace-card" aria-labelledby="create-task-heading">
          <h2 id="create-task-heading">Create task</h2>
          <form className="workspace-form" onSubmit={handleCreateTask} noValidate>
            <div className="workspace-form-grid">
              <div className="form-field">
                <label htmlFor="task-title-input">Title</label>
                <input
                  id="task-title-input"
                  value={newTitle}
                  onChange={(event) => setNewTitle(event.target.value)}
                  maxLength={240}
                  aria-invalid={createError ? "true" : "false"}
                />
              </div>
              <div className="form-field">
                <label htmlFor="task-desc-input">Description (optional)</label>
                <input
                  id="task-desc-input"
                  value={newDescription}
                  onChange={(event) => setNewDescription(event.target.value)}
                  maxLength={12000}
                />
              </div>
              <div className="form-field">
                <label htmlFor="task-status-select">Status</label>
                <select id="task-status-select" value={newStatus} onChange={(event) => setNewStatus(event.target.value as TaskStatus)} aria-invalid={createError ? "true" : "false"}>
                  {STATUS_OPTIONS.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="task-priority-select">Priority</label>
                <select id="task-priority-select" value={newPriority} onChange={(event) => setNewPriority(event.target.value as TaskPriority)} aria-invalid={createError ? "true" : "false"}>
                  {PRIORITY_OPTIONS.map((option) => (
                    <option key={option} value={option}>{option}</option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="task-assignee-select">Assignee</label>
                <select id="task-assignee-select" value={newAssigneeId} onChange={(event) => setNewAssigneeId(event.target.value)}>
                  <option value="">Unassigned</option>
                  {members.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.fullName} ({member.role})
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="task-due-input">Due date (optional)</label>
                <input id="task-due-input" type="date" value={newDueDate} onChange={(event) => setNewDueDate(event.target.value)} />
              </div>
            </div>
            {createError && <div className="field-error" role="alert">{createError}</div>}
            <div className="workspace-form-actions">
              <button className="auth-submit workspace-submit" type="submit" disabled={creating}>
                {creating ? "Creating…" : "Create task"}
              </button>
            </div>
          </form>
        </section>
      )}

      {loadingProjects || loadingTasks ? (
        <div className="notice" role="status">Loading tasks…</div>
      ) : !selectedProjectId ? (
        <div className="notice" role="status">No active project available to display tasks.</div>
      ) : visibleTasks.length === 0 ? (
        <div className="notice" role="status">
          {onlyMine ? "No tasks are currently assigned to you in this project." : "No active tasks in this project yet."}
        </div>
      ) : (
        <div className="workspace-split">
          <section className="workspace-card" aria-labelledby="tasks-list-heading">
            <h2 id="tasks-list-heading">Task list ({visibleTasks.length})</h2>
            <ul className="resource-list">
              {visibleTasks.map((task) => {
                const canEditStatus = canManage || task.assigneeUserId === currentUserId;
                return (
                  <li key={task.id} className={task.id === selectedTask?.id ? "resource-item resource-item-active" : "resource-item"}>
                    <div className="task-row-main">
                      <button
                        type="button"
                        className="resource-select-button"
                        aria-pressed={task.id === selectedTask?.id}
                        onClick={() => setSelectedTaskId(task.id)}
                      >
                        <strong>{task.title}</strong>
                        <small>
                          v{task.version} · {task.priority} priority ·{" "}
                          {task.assigneeUserId
                            ? memberNameById.get(task.assigneeUserId) ?? (task.assigneeUserId === currentUserId ? "Assigned to you" : "Assigned member")
                            : "Unassigned"}
                          {task.dueDate ? ` · Due ${task.dueDate}` : ""}
                        </small>
                      </button>
                      <div className="task-inline-controls">
                        <label className="sr-only" htmlFor={`status-${task.id}`}>Status for {task.title}</label>
                        <select
                          id={`status-${task.id}`}
                          value={task.status}
                          disabled={!canEditStatus || updatingTaskId === task.id}
                          onChange={(event) => void handlePatchTask(task, { status: event.target.value as TaskStatus })}
                        >
                          {STATUS_OPTIONS.map((option) => (
                            <option key={option} value={option}>{option}</option>
                          ))}
                        </select>
                        {canManage && (
                          <>
                            <label className="sr-only" htmlFor={`priority-${task.id}`}>Priority for {task.title}</label>
                            <select
                              id={`priority-${task.id}`}
                              value={task.priority}
                              disabled={updatingTaskId === task.id}
                              onChange={(event) => void handlePatchTask(task, { priority: event.target.value as TaskPriority })}
                            >
                              {PRIORITY_OPTIONS.map((option) => (
                                <option key={option} value={option}>{option}</option>
                              ))}
                            </select>
                            <label className="sr-only" htmlFor={`assignee-${task.id}`}>Assignee for {task.title}</label>
                            <select
                              id={`assignee-${task.id}`}
                              value={task.assigneeUserId ?? ""}
                              disabled={updatingTaskId === task.id}
                              onChange={(event) => void handlePatchTask(task, { assigneeUserId: event.target.value || null })}
                            >
                              <option value="">Unassigned</option>
                              {members.map((member) => (
                                <option key={member.id} value={member.id}>{member.fullName}</option>
                              ))}
                            </select>
                          </>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="workspace-card" aria-labelledby="task-detail-heading">
            <h2 id="task-detail-heading">Comments &amp; activity</h2>
            {!selectedTask ? (
              <div className="notice" role="status">Select a task to inspect comments and history.</div>
            ) : (
              <>
                <p><strong>{selectedTask.title}</strong></p>
                {selectedTask.description && <p className="muted">{selectedTask.description}</p>}
                {!canManage && selectedTask.assigneeUserId !== currentUserId && (
                  <p className="muted">Members may change status only on tasks assigned to them, and can post comments.</p>
                )}

                <form className="inline-form" onSubmit={handleAddComment} noValidate>
                  <div className="form-field">
                    <label htmlFor="task-comment-input">Add comment</label>
                    <input
                      id="task-comment-input"
                      value={commentBody}
                      onChange={(event) => setCommentBody(event.target.value)}
                      maxLength={10000}
                    />
                  </div>
                  <button className="secondary-button" type="submit" disabled={postingComment || !commentBody.trim()}>
                    {postingComment ? "Posting…" : "Post comment"}
                  </button>
                </form>

                <div className="workspace-subsection">
                  <h3>Comments ({comments.length})</h3>
                  {comments.length === 0 ? (
                    <p className="muted">No comments yet.</p>
                  ) : (
                    <ul className="compact-list">
                      {comments.map((comment) => (
                        <li key={comment.id}>
                          <span>{comment.body}</span>
                          <small>{new Date(comment.createdAt).toLocaleString()}</small>
                        </li>
                      ))}
                    </ul>
                  )}
                  {commentsCursor && (
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={() => void listTaskComments(organization.id, selectedTask.id, { limit: 20, cursor: commentsCursor })
                        .then((page) => {
                          setComments((current) => [...current, ...page.comments]);
                          setCommentsCursor(page.nextCursor);
                        })}
                    >
                      Load older comments
                    </button>
                  )}
                </div>

                <div className="workspace-subsection">
                  <h3>Activity ({activity.length})</h3>
                  {activity.length === 0 ? (
                    <p className="muted">No recorded activity.</p>
                  ) : (
                    <ul className="compact-list">
                      {activity.map((item) => (
                        <li key={item.id}>
                          <span>{item.eventType} (v{item.taskVersion})</span>
                          <small>{new Date(item.createdAt).toLocaleString()}</small>
                        </li>
                      ))}
                    </ul>
                  )}
                  {activityCursor && (
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={() => void listTaskActivity(organization.id, selectedTask.id, { limit: 20, cursor: activityCursor })
                        .then((page) => {
                          setActivity((current) => [...current, ...page.activity]);
                          setActivityCursor(page.nextCursor);
                        })}
                    >
                      Load older activity
                    </button>
                  )}
                </div>
                <AttachmentList
                  organizationId={organization.id}
                  taskId={selectedTask.id}
                  refreshToken={attachmentRefreshToken}
                />
                {(canManage || selectedTask.assigneeUserId === currentUserId) ? (
                  <AttachmentUpload
                    organizationId={organization.id}
                    taskId={selectedTask.id}
                    onUploadComplete={() => setAttachmentRefreshToken((current) => current + 1)}
                  />
                ) : (
                  <p className="muted" role="status">
                    Task attachments can be added by organization managers or the assigned member.
                  </p>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
