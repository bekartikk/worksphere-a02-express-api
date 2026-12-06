# WorkSphere - A01 Frontend Architecture

## 1. Product purpose
WorkSphere is a multi-tenant work-management application for projects, tasks, collaboration, automation, and delivery insights. It presents Owner, Admin, Project Manager, Member, and separate Platform Administrator roles. Some workflows remain unavailable.

## 2. Technology
- Next.js 15 App Router, React 19, TypeScript 5.7.
- Global CSS for styling and responsive layouts.
- Playwright for browser tests; Node test runner for unit tests.

Sources: `frontend/package.json`, `frontend/README.md`.

## 3. Routes
`/` landing page; `/login` and `/register` authentication; `/workspace` organization overview; `/workspace/projects`, `/workspace/tasks`, `/workspace/members`, `/workspace/teams`, `/workspace/invitations`, `/workspace/reports` organization modules; `/platform` platform administration.

Source: `frontend/src/app/`.

## 4. Components
- RootLayout: HTML shell, CSS, AuthProvider.
- AuthForm: shared login and registration forms.
- AuthProvider: authentication UI state.
- WorkspacePage: retrieves user, organizations, and platform status.
- WorkspaceHome: role-specific presentation.
- WorkspaceShell: shared header, navigation, account controls, organization selector.
- Workspace layouts: role-specific presentations.
- MobileWorkspaceNavigation: expandable mobile navigation.

Sources: `frontend/src/app/`, `frontend/src/components/`, `frontend/src/lib/workspace.mjs`.

## 5. Server and Client Components
Server Components handle route rendering and session checks. Client Components handle forms, UI state, sign-out, mobile navigation, and interactive modules.

Sources: `frontend/src/app/`, `frontend/src/components/`.

## 6. Authentication
Server helpers read the session cookie and check user, organizations, and platform status through backend APIs. Browser requests use same-origin `/api/v1` paths and credentials, rewritten by `frontend/next.config.ts`.

Tokens are not stored in localStorage or sessionStorage. AuthProvider holds safe user data and UI state, not tokens. Frontend checks do not replace backend authorization.

Sources: `frontend/src/lib/server-auth.ts`, `frontend/src/lib/api.mjs`, `frontend/src/components/auth-provider.tsx`, `frontend/next.config.ts`.

## 7. Roles and organizations
The selected organization's role determines its overview and navigation. Internal `manager` is displayed as "Project Manager." WorkspacePage accepts an organization ID only from the accessible list; otherwise it selects the first accessible organization.

The selector appears when more than one accessible organization exists. Switching uses a GET form. Role presentation is not an authorization boundary; backend endpoints must enforce access.

Sources: `frontend/src/app/workspace/page.tsx`, `frontend/src/components/workspace-home.tsx`, `frontend/src/components/workspaces/workspace-shell.tsx`.

## 8. Forms and accessibility
AuthForm provides labels, validation, invalid-field focus, accessible error associations, alert/status messages, and duplicate-submission prevention. CSS provides visible focus indicators.

The user reported screen-reader and keyboard checks passed on 2026-12-04; they were not independently witnessed. Screenshots do not prove Narrator announcements. This is not a complete WCAG audit.

Sources: `frontend/src/components/auth-form.tsx`, `frontend/src/app/globals.css`, `docs/assessment-01/evidence/2026-12-04-a01-manual-accessibility/manual-accessibility-results.txt`.

## 9. Responsive design
CSS media queries adapt layouts. Narrow workspace navigation uses an expandable control with `aria-expanded` and `aria-controls`. The user reported checking it at approximately 395 px; this was not independently witnessed.

Source: `frontend/src/components/workspaces/mobile-workspace-navigation.tsx`.

## 10. Testing and evidence
Recorded evidence: 22 frontend unit-test passes, 54 mock-backed Playwright passes, lint and configured production build passed, and 14 mock-backed screenshots. Five additional screenshots support user-reported manual checks.

Mock-backed tests do not prove live database integration, production authorization, or full accessibility conformance.

Sources: `docs/assessment-01/evidence/2026-12-04-a01-remaining-evidence/README.md`, `docs/assessment-01/evidence/2026-12-04-a01-manual-accessibility/manual-accessibility-results.txt`.

## 11. Limitations
Organization settings, ownership transfer, platform directory, and platform operations remain unavailable. Live backend integration and independent accessibility verification remain incomplete.

## 12. Conclusion
WorkSphere uses Next.js, reusable React components, server-side session checks, role-specific presentations, and responsive CSS. A01 remains **PARTIAL**; this document does not establish assessment completion.
