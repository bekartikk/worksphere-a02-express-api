# WorkSphere Product Demonstration — Video Script

**Target duration:** 6–8 minutes  
**Format:** 1920×1080, 16:9, 30 fps  
**Recording:** Actual deployed application; voice-over or clear narration

## Pre-recording checklist

- Use a dedicated demo account and sanitized browser profile.
- Confirm the deployed site is available immediately before recording.
- Close unrelated tabs and hide notifications.
- Do not show passwords, MFA codes, cookies, tokens, environment variables, database URLs, or private user information.
- Use the existing demo organization/project/task. Avoid creating more production data during recording.
- If the application behaves differently on recording day, stop and update the script rather than narrating an expected result.

## Scene 1 — Introduction (0:00–0:40)

**Screen:** Title slide, then WorkSphere login page.

**Narration:**
“Hello. This is WorkSphere, a web-based SaaS application designed to bring project planning, task management, team collaboration, and delivery tracking into one workspace. In this demonstration, I will walk through the production application and show the workflows that have been tested.”

## Scene 2 — Authentication and workspace (0:40–1:25)

**Screen:** Sign in using the dedicated demo account; show workspace landing page.

**Narration:**
“Users sign in to access their workspace. The authentication flow has been manually exercised in production, including successful login, session persistence after refresh, logout, rejection of an incorrect password, and a tenant-boundary access check.”

**Evidence note:** These six authentication scenarios were reported as manually passed by the project owner. Do not claim an independently captured automated production test unless one is later produced.

## Scene 3 — Organization and membership (1:25–2:10)

**Screen:** Show the WorkSphere organization context and Members page.

**Narration:**
“WorkSphere organizes collaboration around organizations and memberships. The demonstrated organization was created successfully, and the signed-in account is shown with the Owner role. The member directory also loads for this organization.”

## Scene 4 — Projects (2:10–3:00)

**Screen:** Open Projects, show the existing WorkSphere Production Test project and its details.

**Narration:**
“Projects provide a workspace for organizing delivery. In this production walkthrough, a project was created and then retrieved in the project list and detail view. The project detail view also exposes related milestone and attachment areas.”

Do not claim milestone or attachment operations work unless separately tested.

## Scene 5 — Tasks and activity (3:00–4:10)

**Screen:** Open Tasks, show the existing task, status, priority, assignee, and activity panel.

**Narration:**
“Tasks can be associated with a project and include a title, description, status, priority, and assignee. A production task was created and displayed in the task list. Its status was changed from To Do to In Progress. The activity panel showed a task-created event.”

If the current task status is not In Progress, describe the actual visible status. Do not modify production data during recording unless explicitly approved.

## Scene 6 — Invitations (4:10–4:50)

**Screen:** Open Invitations; show the form and issued-invitations area without submitting.

**Narration:**
“The invitation interface provides a role selection and an acceptance flow. At the time of this review, email delivery is not enabled; the interface indicates that a one-time acceptance token must be shared manually. Invitation creation and acceptance across separate accounts are still pending end-to-end verification.”

## Scene 7 — Reports and limitations (4:50–5:35)

**Screen:** Open Reports and show the unavailable state.

**Narration:**
“The reporting page is present in the application, but analytics reporting is currently unavailable in the production environment. Organization settings and ownership transfer are also unavailable. These limitations are disclosed rather than presented as completed functionality.”

## Scene 8 — Conclusion (5:35–6:10)

**Screen:** Return to workspace or show a summary slide.

**Narration:**
“This demonstration showed the production workflows that have been observed: authentication, organization creation, project creation, task creation and status update, and member listing. Additional areas—including teams, milestones, comments, attachments, invitations, and archive workflows—remain under verification. Thank you.”

## Recording acceptance checklist

- [ ] All scenes use the actual current application.
- [ ] No secrets or private data are visible.
- [ ] Narration matches the on-screen behavior.
- [ ] Known limitations are disclosed.
- [ ] Video opens and plays from beginning to end.
- [ ] Audio is clear and captions are added if required.
