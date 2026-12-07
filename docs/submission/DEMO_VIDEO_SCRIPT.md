# WorkSphere Product Demonstration — Video Script

**Target duration:** 6–8 minutes  
**Format:** 1920×1080, 16:9, 30 fps  
**Recording:** Actual deployed application; narration must match the live screen

## Pre-recording checklist

- Use a dedicated demo account and sanitized browser profile.
- Confirm the deployed site is available immediately before recording.
- Close unrelated tabs and hide notifications.
- Never show passwords, MFA codes, cookies, invitation tokens, environment variables, database URLs, or private user information.
- Use the existing demo organization, project, task, team, and milestone. Avoid creating more production data.
- If the application behaves differently on recording day, stop and revise the narration.

## Scene 1 — Introduction (0:00–0:30)

**Screen:** Title slide, then WorkSphere login page.

**Narration:**  
“Hello. This is WorkSphere, a web-based SaaS application designed to bring project planning, task management, team collaboration, and delivery tracking into one workspace. I will demonstrate the production workflows that have been manually tested and clearly identify current limitations.”

## Scene 2 — Authentication and workspace (0:30–1:10)

**Screen:** Sign in and show workspace.

**Narration:**  
“The deployed application provides an authenticated workspace. The owner reported successful production checks for registration, login, session persistence after refresh, logout protection, incorrect-password rejection, and a cross-user workspace access check. These are manual owner-reported checks, not an independent security certification.”

## Scene 3 — Organization, members, and teams (1:10–2:10)

**Screen:** Show organization, Members, Production Verification Team, Kittu membership and role.

**Narration:**  
“WorkSphere organizes collaboration around organizations and memberships. In the production walkthrough, a second account joined the organization, its organization role was changed from Manager to Member, and it was assigned to a team with the team-level role Lead. Organization roles and team roles are separate.”

## Scene 4 — Project and milestone (2:10–3:00)

**Screen:** Show the updated project name and Production Verification Milestone.

**Narration:**  
“The project workflow was exercised in production: a project was edited and a milestone was created. The current visible state is shown here.”

## Scene 5 — Tasks and activity (3:00–4:10)

**Screen:** Show task status, High priority, Kittu assignee, comment, and activity feed.

**Narration:**  
“The task workflow supports status, priority, assignee, and comments. The owner reported successful production updates to High priority and the Kittu assignee, plus a task comment. The activity feed displayed task-created and task-updated entries. This verifies basic event visibility, not detailed field-by-field audit history.”

## Scene 6 — Invitations and archive (4:10–5:00)

**Screen:** Show invitation page without exposing any token; then show the archived project state only if safe and useful.

**Narration:**  
“Invitation creation and acceptance were manually tested with a second account. Email delivery is not enabled, so the current process relies on manually sharing a one-time token. The project archive action was also tested; restore or unarchive was not tested.”

Do not display an actual invitation token, even briefly.

## Scene 7 — Known limitations (5:00–6:00)

**Screen:** Show Reports unavailable message if still present. Do not trigger attachment upload again just for the recording.

**Narration:**  
“Two production limitations are important to disclose. Analytics reporting, organization settings, and ownership transfer were observed unavailable. Project and task attachment uploads returned a temporary-unavailable message, so successful upload and download have not been demonstrated. These are recorded as limitations rather than hidden.”

## Scene 8 — Conclusion (6:00–6:30)

**Screen:** Return to workspace or show a summary slide.

**Narration:**  
“The production walkthrough recorded 11 passing and 2 failing results across the 13 tracked workflows. The failures are the project and task attachment upload workflows. This demonstration distinguishes manually tested production behavior from automated tests and features that still need work. Thank you.”

## Recording acceptance checklist

- [ ] Every scene shows the actual current application.
- [ ] No secrets, tokens, or private data are visible.
- [ ] Narration matches the visible behavior.
- [ ] Known limitations are disclosed.
- [ ] Video opens and plays from beginning to end.
- [ ] Audio is clear and captions are added if required.
