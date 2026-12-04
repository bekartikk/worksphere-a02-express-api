# Assessment 01 — Learner Demonstration Guide

Use this guide to explain the existing frontend architecture during the A01
demonstration. It describes what the source does; it is not evidence that a
learner has completed the demonstration.

## 1. Role-specific workspaces

The App Router workspace pages load authenticated data on the server and pass
it to the shared workspace presentation. `workspace-layouts.tsx` selects the
role shell, while `workspace-shell.tsx` shares the header, navigation, user
menu, and organization picker.

- **Platform Administrator:** a separate platform shell and route. Its status
  comes from the backend platform check; it does not imply access to private
  organization projects or tasks.
- **Organization Owner:** owner-specific organization navigation.
- **Project Manager:** the database role remains `manager`; the UI label is
  “Project Manager.”
- **Member:** member-specific navigation and explicit unavailable/empty states.
- **Organization Admin:** a separate restricted organization presentation;
  it does not show owner-only or platform-administration controls.

The implementations are in `frontend/src/components/workspaces/` and are
selected by `frontend/src/components/workspace-home.tsx`.

## 2. Server Components and Client Components

The App Router pages, including `frontend/src/app/workspace/page.tsx` and
`frontend/src/app/platform/page.tsx`, are Server Components. They can read the
request cookie and perform session/platform-status checks before rendering.
`frontend/src/lib/server-auth.ts` makes same-origin backend requests while
forwarding the validated session cookie.

Client Components are used where browser interaction requires state or event
handlers: `auth-form.tsx` validates and submits login/registration forms,
`auth-provider.tsx` maintains UI session state, `sign-out-button.tsx` handles
logout interaction, and `mobile-workspace-navigation.tsx` controls the mobile
navigation disclosure.

## 3. Protected routes and authorization boundary

The server page for `/workspace` checks the session and loads organizations
from the authenticated API response. `/platform` checks the separate
backend-confirmed platform-admin status. These frontend checks control page
rendering and navigation; they are not the authorization boundary. Backend
middleware and database checks must authorize each protected operation. The
browser does not prove tenant isolation merely by hiding a link or selecting
an organization. This A01 publication contains the frontend boundary and mock
tests; it does not verify live Express authorization or HTTP-to-PostgreSQL
behavior.

## 4. What the demonstrations prove

The Playwright suite uses a local mock API. It demonstrates frontend flows,
role presentations, protected-page presentation, errors, and responsive
behavior; it does not prove live backend authorization or database tenant
isolation. The current recorded run has 54 passing mock-backed Playwright
tests and 14 mock-backed screenshots; screenshots are not included in this
source publication.

A separate browser authentication flow was recorded on 2026-12-01 against the
local database: registration/session, login, logout, `/api/v1/auth/me`, and the
logged-out `/workspace` redirect. That is authentication evidence only; it
does not verify project/task operations, organization membership management,
or general cross-tenant access.

## Suggested short walkthrough

1. Show the App Router pages and point out that workspace and platform pages
   make their session/access decisions on the server.
2. Follow `WorkspaceHome` into the role-specific layout and explain that the
   role selects presentation and navigation.
3. Show one interactive Client Component, such as the mobile navigation or
   login form, and explain why it needs browser state.
4. Explain that the backend rechecks identity and permissions for real
   operations; frontend role presentation is not trusted for authorization.
5. Identify the mock-backed tests/screenshots separately from the recorded
   local live authentication flow, and state their limits plainly.

## Pending demonstration and checks

The learner still needs to perform and explain the walkthrough. Manual
screen-reader and 200% zoom/reflow evidence remains pending. Automated checks
and mock-backed screenshots are not substitutes for those manual checks.
