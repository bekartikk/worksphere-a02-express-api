export interface SafeUser {
  id: string;
  email: string;
  fullName: string;
  createdAt: string;
}

export type OrganizationRole = "owner" | "admin" | "manager" | "member";

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  role: OrganizationRole;
  createdAt: string;
}

export interface LoginValues {
  email: string;
  password: string;
}

export interface RegistrationValues extends LoginValues {
  name: string;
}

export interface FieldErrors {
  name?: string;
  email?: string;
  password?: string;
}

export class ApiError extends Error {
  status: number;
  code: string;
  currentVersion?: number;
  constructor(status: number, code: string, message: string, extra?: { currentVersion?: number });
}

export type TaskStatus = "todo" | "in_progress" | "blocked" | "done";
export type TaskPriority = "low" | "normal" | "high" | "urgent";
export type TeamRole = "lead" | "member";
export type InvitationStatus = "pending" | "accepted" | "revoked" | "expired";

export interface ProjectRecord {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  status: "active" | "archived";
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface MilestoneRecord {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  description: string | null;
  dueDate: string | null;
  position: number;
  status: "active" | "archived";
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface TaskRecord {
  id: string;
  organizationId: string;
  projectId: string;
  milestoneId: string | null;
  parentTaskId: string | null;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeUserId: string | null;
  dueDate: string | null;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface TaskCommentRecord {
  id: string;
  taskId: string;
  authorUserId: string;
  body: string;
  createdAt: string;
}

export interface TaskActivityRecord {
  id: string;
  taskId: string;
  actorUserId: string;
  eventType: string;
  taskVersion: number;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface OrganizationMemberRecord {
  id: string;
  fullName: string;
  role: OrganizationRole;
  joinedAt: string;
}

export interface TeamRecord {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemberRecord {
  organizationId: string;
  teamId: string;
  userId: string;
  role: TeamRole;
  addedByUserId: string;
  joinedAt: string;
}

export interface InvitationRecord {
  id: string;
  organizationId: string;
  email: string;
  role: OrganizationRole;
  invitedByUserId: string;
  status: InvitationStatus;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedByUserId: string | null;
  revokedAt: string | null;
  revokedByUserId: string | null;
}

export type AttachmentState = "pending" | "available" | "failed" | "rejected" | "deleted";

export interface AttachmentRecord {
  id: string;
  organizationId: string;
  projectId: string;
  taskId: string | null;
  uploadedByUserId: string;
  filename: string;
  mediaType: "application/pdf" | "image/png" | "image/jpeg" | "image/webp" | null;
  byteSize: number | null;
  state: AttachmentState;
  createdAt: string;
  updatedAt: string;
  scanCompletedAt: string | null;
  storageDeletedAt: string | null;
}

export type AttachmentUploadTarget =
  | { projectId: string; taskId?: never }
  | { taskId: string; projectId?: never };

export interface AnalyticsOverviewPayload {
  organization_id: string;
  as_of_date: string;
  window_start: string | null;
  window_end: string | null;
  total_projects: number;
  active_projects: number;
  total_tasks: number;
  completion_rate_pct: number;
  total_estimated_hours: number | null;
  total_logged_hours: number | null;
  metric_availability: Record<string, "available" | "partial" | "unavailable">;
  status_distribution: Array<{ key: string; count: number; percentage: number }>;
  priority_distribution: Array<{ key: string; count: number; percentage: number }>;
  overdue_metrics: { overdue_count: number; due_within_7_days_count: number; unassigned_open_count: number };
}

export function validateLogin(values: LoginValues): FieldErrors;
export function validateRegistration(values: RegistrationValues): FieldErrors;
export function register(values: RegistrationValues): Promise<{ user: SafeUser }>;
export function login(values: LoginValues): Promise<{ user: SafeUser }>;
export function logout(): Promise<void>;
export function getCurrentUser(): Promise<
  { status: "authenticated"; user: SafeUser } | { status: "unauthenticated" }
>;
export function refreshSession(): Promise<{ user: SafeUser }>;
export function restoreCurrentUser(): Promise<
  { status: "authenticated"; user: SafeUser } | { status: "unauthenticated" }
>;
export function discoverOrganizations(): Promise<OrganizationSummary[]>;
export function createOrganization(input: { name: string; slug: string }): Promise<OrganizationSummary>;
export function listProjects(organizationId: string, options?: { limit?: number }): Promise<ProjectRecord[]>;
export function getProject(organizationId: string, projectId: string): Promise<ProjectRecord>;
export function createProject(organizationId: string, input: { name: string; description?: string | null }): Promise<ProjectRecord>;
export function updateProject(organizationId: string, projectId: string, input: { name?: string; description?: string | null; archived?: boolean }): Promise<ProjectRecord>;
export function listMilestones(organizationId: string, projectId: string, options?: { limit?: number }): Promise<MilestoneRecord[]>;
export function createMilestone(organizationId: string, projectId: string, input: { name: string; description?: string | null; dueDate?: string | null; position?: number }): Promise<MilestoneRecord>;
export function listTasks(organizationId: string, projectId: string, options?: { limit?: number }): Promise<TaskRecord[]>;
export function getTask(organizationId: string, taskId: string): Promise<TaskRecord>;
export function createTask(organizationId: string, projectId: string, input: { title: string; description?: string | null; status?: TaskStatus; priority?: TaskPriority; milestoneId?: string | null; assigneeUserId?: string | null; dueDate?: string | null }): Promise<TaskRecord>;
export function updateTask(organizationId: string, taskId: string, input: { expectedVersion: number; title?: string; description?: string | null; status?: TaskStatus; priority?: TaskPriority; assigneeUserId?: string | null; dueDate?: string | null; archived?: boolean }): Promise<TaskRecord>;
export function listTaskComments(organizationId: string, taskId: string, options?: { limit?: number; cursor?: string }): Promise<{ comments: TaskCommentRecord[]; nextCursor: string | null }>;
export function addTaskComment(organizationId: string, taskId: string, body: string): Promise<TaskCommentRecord>;
export function listTaskActivity(organizationId: string, taskId: string, options?: { limit?: number; cursor?: string }): Promise<{ activity: TaskActivityRecord[]; nextCursor: string | null }>;
export function listOrganizationMembers(organizationId: string, options?: { limit?: number; offset?: number }): Promise<{ members: OrganizationMemberRecord[]; nextOffset: number | null }>;
export function updateOrganizationMemberRole(organizationId: string, userId: string, role: OrganizationRole): Promise<{ id: string; role: OrganizationRole; joinedAt: string }>;
export function removeOrganizationMember(organizationId: string, userId: string): Promise<void>;
export function listTeams(organizationId: string, options?: { limit?: number; offset?: number }): Promise<{ teams: TeamRecord[]; nextOffset: number | null }>;
export function createTeam(organizationId: string, input: { name: string; description?: string | null }): Promise<TeamRecord>;
export function updateTeam(organizationId: string, teamId: string, input: { name?: string; description?: string | null }): Promise<TeamRecord>;
export function listTeamMembers(organizationId: string, teamId: string, options?: { limit?: number; offset?: number }): Promise<{ members: TeamMemberRecord[]; nextOffset: number | null }>;
export function addTeamMember(organizationId: string, teamId: string, input: { userId: string; role: TeamRole }): Promise<TeamMemberRecord>;
export function updateTeamMemberRole(organizationId: string, teamId: string, userId: string, role: TeamRole): Promise<TeamMemberRecord>;
export function removeTeamMember(organizationId: string, teamId: string, userId: string): Promise<void>;
export function listInvitations(organizationId: string, options?: { limit?: number; offset?: number; status?: InvitationStatus }): Promise<{ invitations: InvitationRecord[]; nextOffset: number | null }>;
export function createInvitation(organizationId: string, input: { email: string; role: OrganizationRole }): Promise<{ invitation: InvitationRecord; acceptanceToken: string }>;
export function revokeInvitation(organizationId: string, invitationId: string): Promise<InvitationRecord>;
export function acceptInvitation(token: string): Promise<{ organizationId: string; role: OrganizationRole; joinedAt: string }>;
export function getAnalyticsOverview(organizationId: string, query?: { start_date?: string; end_date?: string; as_of_date?: string }): Promise<AnalyticsOverviewPayload>;

export function validateAttachmentFile(file: Pick<File, "name" | "size">): string | null;
export function listProjectAttachments(organizationId: string, projectId: string, options?: { limit?: number; offset?: number }): Promise<{ attachments: AttachmentRecord[]; nextOffset: number | null }>;
export function listTaskAttachments(organizationId: string, taskId: string, options?: { limit?: number; offset?: number }): Promise<{ attachments: AttachmentRecord[]; nextOffset: number | null }>;
export function getAttachmentMetadata(organizationId: string, attachmentId: string): Promise<AttachmentRecord>;
export function uploadAttachment(organizationId: string, target: AttachmentUploadTarget, file: Blob, filename: string, idempotencyKey: string): Promise<{ attachment: AttachmentRecord; replayed: boolean }>;
export function downloadAttachment(organizationId: string, attachmentId: string): Promise<{ blob: Blob }>;
