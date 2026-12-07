# WorkSphere frontend

WorkSphere uses the Next.js App Router, React 19, and TypeScript. This frontend provides the public homepage, login and registration, invitation acceptance through [`AcceptInvitationCard`](src/components/workspaces/accept-invitation-card.tsx) on workspace pages, server-checked workspace entry points (`/workspace`, `/platform`), role-specific presentations, and interactive workspace views for projects, tasks, members, teams, invitations, and analytics reports. Playwright checks run against a local mock API; live Express HTTP-to-PostgreSQL coverage remains unverified.

## Architecture

- `src/app/` contains the public, authentication, organization workspace, and platform-admin routes.
- `/workspace` keeps one URL and selects the workspace from the authenticated user's server-returned memberships. Owner, organization admin, manager (shown as Project Manager), and member use explicit layout components that share `WorkspaceShell`.
- `/platform` is a separate route. Its server page checks the authenticated session and backend platform-admin status before rendering the platform layout. Platform status does not imply access to private organization data.
- Route pages and server-auth helpers are Server Components/server-only code. Forms, session UI state, sign-out, and the expandable mobile navigation are Client Components because they handle interaction and browser state.
- The root `AuthProvider` exposes safe user UI state only. It does not contain a session token or authorize API operations.

### Route map

| Route | File | Component type | Access control | Description |
|---|---|---|---|---|
| `/` | `src/app/page.tsx` | Server Component | Public | Marketing landing page with platform overview and auth links |
| `/login` | `src/app/login/page.tsx` | Server Component | Public (redirects if authenticated) | Login interface; accepts `returnTo` and `logout=unconfirmed` params |
| `/register` | `src/app/register/page.tsx` | Server Component | Public (redirects if authenticated) | Registration interface; accepts `returnTo` param |
| `/workspace` | `src/app/workspace/page.tsx` | Server Component | Authenticated session | Multi-tenant organization workspace with role dispatch and org picker |
| `/workspace/projects` | `src/app/workspace/projects/page.tsx` | Server + Client | Organization member | Organization projects list, creation, and detail updates |
| `/workspace/tasks` | `src/app/workspace/tasks/page.tsx` | Server + Client | Organization member | Task list, creation, assignment, status/priority updates |
| `/workspace/members` | `src/app/workspace/members/page.tsx` | Server + Client | Organization member; roster restricted to Owner / Admin / Manager | Restricted organization member roster and team views |
| `/workspace/teams` | `src/app/workspace/teams/page.tsx` | Server + Client | Organization member; management restricted by role | Team views and role-limited management |
| `/workspace/invitations` | `src/app/workspace/invitations/page.tsx` | Server + Client | Owner / Admin | Invitation creation, listing, and revocation |
| `/workspace/reports` | `src/app/workspace/reports/page.tsx` | Server + Client | Owner / Admin / Manager | Organization analytics overview or explicit unavailable state |
| `/platform` | `src/app/platform/page.tsx` | Server Component | Platform Administrator | Isolated platform administration workspace (renders 403 on non-admin) |

Boundary fallbacks:
- `src/app/workspace/loading.tsx` and `src/app/workspace/error.tsx` provide status and error boundaries for `/workspace`.
- `src/app/platform/loading.tsx` and `src/app/platform/error.tsx` provide status and error boundaries for `/platform`.

### Component rendering strategy

| Component | File | Rendering type | Rationale |
|---|---|---|---|
| `RootLayout` | `src/app/layout.tsx` | Server Component | Base HTML shell; injects `AuthProvider` and global styling without client runtime cost |
| `HomePage` | `src/app/page.tsx` | Server Component | Static marketing content rendered entirely on the server |
| `LoginPage` | `src/app/login/page.tsx` | Server Component | Server-side cookie check; redirects authenticated users before HTML render |
| `RegisterPage` | `src/app/register/page.tsx` | Server Component | Server-side cookie check; redirects authenticated users before HTML render |
| `WorkspacePage` | `src/app/workspace/page.tsx` | Server Component | Server-side parallel fetch of user, organizations, and platform status via cookies |
| `PlatformPage` | `src/app/platform/page.tsx` | Server Component | Server-side session and platform-admin privilege verification |
| `server-auth.ts` | `src/lib/server-auth.ts` | Server-only module | Reads HTTP-only cookies and queries backend services; protected by `"server-only"` |
| `AuthProvider` | `src/components/auth-provider.tsx` | Client Component (`"use client"`) | React Context managing UI authentication state, refresh, and logout tracking |
| `AuthForm` | `src/components/auth-form.tsx` | Client Component (`"use client"`) | Interactive form state, validation, submission, loading states, and focus management |
| `SignOutButton` | `src/components/sign-out-button.tsx` | Client Component (`"use client"`) | User menu action handling async logout call and unconfirmed error fallback |
| `MobileWorkspaceNavigation` | `src/components/workspaces/mobile-workspace-navigation.tsx` | Client Component (`"use client"`) | Responsive drawer toggle managing `aria-expanded` and visibility on small viewports |
| `WorkspaceHome` | `src/components/workspace-home.tsx` | Server-compatible | Pure presentation dispatcher rendering role workspace or no-membership account view |
| `WorkspaceShell` | `src/components/workspaces/workspace-shell.tsx` | Server-compatible | Shared layout shell; uses standard GET `<form>` for org switching without client JS |
| Role overview cards | `src/components/workspaces/*-workspace.tsx` | Server-compatible | Role-specific summary cards and unimplemented-setting notices rendered from props |
| Interactive workspace views | `src/components/workspaces/{projects,tasks,members-teams,invitations,reports}-workspace.tsx`, `accept-invitation-card.tsx` | Client Components (`"use client"`) | Interactive project/task CRUD, member/team management, invitation lifecycle, token acceptance, and analytics state; loaded via `src/lib/workspace-page-data.ts` |

### Role navigation matrix

Defined in `src/lib/workspace.mjs` and `src/components/workspaces/workspace-shell.tsx`:

| Navigation item | Owner (`owner`) | Admin (`admin`) | Project Manager (`manager`) | Member (`member`) | Platform Admin (`platform_admin`) |
|---|---|---|---|---|---|
| **Overview** | Active (`/workspace`) | Active (`/workspace`) | Active (`/workspace`) | Active (`/workspace`) | Active (`/platform`) |
| **Organization settings** | Unavailable | Unavailable | Not in menu | Not in menu | Not in menu |
| **Members** | Active (`/workspace/members`) | Active (`/workspace/members`) | Active (`/workspace/members`) | Not in menu | Not in menu |
| **Teams** | Active (`/workspace/teams`) | Active (`/workspace/teams`) | Active (`/workspace/teams`) | Active (`/workspace/teams`) | Not in menu |
| **Invitations** | Active (`/workspace/invitations`) | Active (`/workspace/invitations`) | Not in menu | Not in menu | Not in menu |
| **Ownership** | Unavailable | Not in menu | Not in menu | Not in menu | Not in menu |
| **Projects** | Active (`/workspace/projects`) | Active (`/workspace/projects`) | Active (`/workspace/projects`) | Active (`/workspace/projects`) | Not in menu |
| **Tasks / My tasks** | Active (`/workspace/tasks`) | Active (`/workspace/tasks`) | Active (`/workspace/tasks`) | Active (`/workspace/tasks`) | Not in menu |
| **Reports** | Active (`/workspace/reports`) | Active (`/workspace/reports`) | Active (`/workspace/reports`) | Not in menu | Not in menu |
| **Organization directory** | Not in menu | Not in menu | Not in menu | Not in menu | Unavailable |
| **Platform operations** | Not in menu | Not in menu | Not in menu | Not in menu | Unavailable |
| **Platform admin link** | Conditional link* | Hidden | Conditional link* | Conditional link* | N/A (current workspace) |

\* *The "Platform administration" link appears in the sidebar only if the backend confirms `platformAdmin: true` for the active user session.*

## Authentication flow

The browser calls same-origin `/api/v1` paths. `next.config.ts` rewrites those paths to the backend origin, allowing the session cookie to remain on the frontend origin. Requests use cookie credentials and disable response caching. Tokens are not written to `localStorage` or `sessionStorage`.

Server workspace pages read only the expected session cookie and forward it to the configured backend for `/api/v1/auth/me`, `/api/v1/organizations`, or `/api/v1/platform/me` checks. The browser provider also checks `/api/v1/auth/me` for interactive state. These checks protect the rendered UI; backend endpoints must independently authenticate and authorize every operation.

## Forms, validation, and error handling

### AuthForm component API

`src/components/auth-form.tsx` is a reusable Client Component used for both registration and authentication:

```typescript
export function AuthForm({
  mode,
  returnTo = "/workspace",
  logoutUnconfirmed = false
}: {
  mode: "login" | "register";
  returnTo?: string;
  logoutUnconfirmed?: boolean;
})
```

- `mode`: `"login"` renders email/password; `"register"` additionally renders the full name field.
- `returnTo`: Sanitized path passed through `safeReturnTo()` to prevent open-redirect vulnerabilities.
- `logoutUnconfirmed`: When `true`, displays an alert informing the user that server-side session revocation could not be verified.

### Client-side validation rules

Validation is executed on submission via `validateLogin()` and `validateRegistration()` (`src/lib/api.mjs`):

| Field | Applicable modes | Rules | Error message |
|---|---|---|---|
| `name` | Register | Must be non-empty after trim; maximum 160 characters | `"Enter your name (up to 160 characters)."` |
| `email` | Login, Register | Must match `/^[^\s@]+@[^\s@]+\.[^\s@]+$/u`; maximum 320 characters | `"Enter a valid email address."` |
| `password` | Login | Must be non-empty string | `"Enter your password."` |
| `password` | Register | Must be non-empty string; maximum 1024 UTF-8 bytes | `"Enter a password of up to 1024 UTF-8 bytes."` |

### Validation and accessibility behavior

1. **Submission blocking & focus management:** When validation errors are detected, submission is halted, the `errors` state (`FieldErrors`) is populated, and focus is automatically transferred to the first invalid input (`nameInput`, `emailInput`, or `passwordInput`).
2. **Error announcements:** If errors are present, a summary alert is displayed above the fields:
   ```html
   <div className="validation-summary" role="alert" aria-live="assertive" aria-label="Form validation errors">
     <p>Please correct the highlighted fields. {count} error(s).</p>
   </div>
   ```
3. **Field-level binding:** Each invalid input sets `aria-invalid="true"` and references its error element via `aria-describedby="{field}-error"`.
4. **Loading protection:** Duplicate submissions are prevented with both a React state (`submitting`) and a mutable ref (`submissionInProgress.current`). While submitting or when auth status is `"loading"`, the submit button is disabled and displays `"Please wait…"`.

### Backend error mapping

`src/lib/api.mjs` translates backend error response codes into safe user messages so internal details, stack traces, and database errors are never exposed:

| Backend error code | Client-facing message |
|---|---|
| `INVALID_CREDENTIALS` | `"Email or password is incorrect."` |
| `REGISTRATION_UNAVAILABLE` | `"Unable to register with these details."` |
| `VALIDATION_ERROR` | `"Check the information and try again."` |
| `AUTHENTICATION_UNAVAILABLE` | `"The service is temporarily unavailable. Please try again."` |
| `UNAUTHENTICATED` | `"Please sign in to continue."` |
| `TOO_MANY_REQUESTS` | `"Too many attempts. Please wait and try again."` |
| Network failure / fetch abort | `"Unable to reach WorkSphere. Check your connection and try again."` (Code: `NETWORK_UNAVAILABLE`) |
| Unmapped 5xx status | `"The service is temporarily unavailable. Please try again."` |
| Unmapped 4xx status | `"The request could not be completed."` |

## Role model and current limits

Organization roles are `owner`, `admin`, `manager`, and `member`; the UI label for `manager` is **Project Manager**. Platform Administrator is a separate backend-verified status, not an organization role. Navigation differences are presentation only. Mock business data is confined to the E2E fixture; the UI does not fabricate unavailable live metrics. The platform page deliberately does not request organization or project data.

## Local development

Use Node.js 22.23.5 and npm 10.9.9 for the documented development baseline, with dependencies already installed. Start the backend separately using the backend's documented local instructions, then from this directory run:

```powershell
npm run dev
```

The local API origin defaults to `http://127.0.0.1:4000`. Production builds require `WORKSPHERE_API_ORIGIN` to be an exact HTTPS origin. Do not put credentials in frontend source or expose server-only environment values through `NEXT_PUBLIC_*` variables.

## Checks

```powershell
npm test
npm run test:e2e
npx tsc --noEmit --incremental false
npm run lint
npm run build
```

`npm run test:e2e` starts a local mock API and Next.js development server with a small Node runner, then runs Playwright in reuse-existing-server mode. The runner checks that its configurable ports are free first and stops only the server processes it started. This keeps Playwright from owning Windows shell-wrapped server processes during teardown. These tests verify frontend behavior and response handling; they do **not** verify real backend authentication, database permissions, tenant isolation, or backend authorization. Live integration testing requires the separately approved local services and test accounts and is not part of these commands.

## Demonstrating Assignment 01

Assignment 01 frontend functionality can be verified either through the automated Playwright test suite or through an interactive browser session backed by the local mock API server.

### Automated verification

Run the comprehensive end-to-end browser suite:

```powershell
npm run test:e2e
```

The runner verifies port availability, starts the mock API on port 4311 and the Next.js server on port 3101, executes all 54 browser test cases, and cleanly shuts down both processes. The suite covers all five workspace presentations at mobile (375px), tablet (768px), and desktop (1440px), as well as login, registration, organization switching, keyboard navigation, and layout overflow at the supported viewports. These are mock-backed frontend checks, not evidence of backend authorization.

For a dated evidence capture, set `WORKSPHERE_A01_EVIDENCE_DIR` to a new directory before running the suite. For example, from this directory in PowerShell:

```powershell
$env:WORKSPHERE_A01_EVIDENCE_DIR = "..\docs\assessment-01\evidence\2026-12-02-a01-final-review"
npm run test:e2e
```

The tests create a unique `run-*` subdirectory and do not overwrite earlier runs. Screenshots contain mock API content and the development-server interface; they are not live-service screenshots.

To save the suite's selected screenshots without replacing older evidence, set `WORKSPHERE_A01_EVIDENCE_DIR` to a new output directory before running `npm run test:e2e`. The test creates a unique run subdirectory for each execution. The screenshots show mock API data and must not be presented as live backend evidence.

### Interactive demonstration walkthrough

To inspect the application manually in a browser, start the mock API server and Next.js development server in two separate Windows PowerShell 5.1 windows:

**Terminal 1 — Mock API server (from `frontend` directory):**
```powershell
$env:WORKSPHERE_MOCK_API_PORT = "4311"
node e2e/mock-api-server.mjs
```

**Terminal 2 — Next.js development server (from `frontend` directory):**
```powershell
$env:WORKSPHERE_API_ORIGIN = "http://127.0.0.1:4311"
npm run dev -- --port 3101
```

Once both processes are running, open `http://127.0.0.1:3101` in your browser.

#### Available mock accounts

The mock API (`frontend/e2e/mock-api-server.mjs`) provides pre-configured test accounts. The password for all existing mock accounts is `e2e-test-password`:

| Email | Full name | Role / Status | Expected demonstration behavior |
|---|---|---|---|
| `owner@example.test` | Avery Owner | Organization Owner (`owner`) | Displays Owner badge, summary cards, and owner navigation (including Ownership) |
| `admin@example.test` | Alex Admin | Organization Admin (`admin`) | Displays Admin badge, summary cards, and admin navigation (no Ownership link) |
| `manager@example.test` | Morgan Manager | Project Manager (`manager`) | Displays "Project Manager" badge, project/task navigation (no member or settings links) |
| `member@example.test` | Mina Member | Member (`member`) | Displays Member badge, summary cards, and assigned work navigation ("My tasks", "Projects") |
| `solo@example.test` | Sam Solo | No organization (`role: null`) | Displays account-level welcome screen with "not a member of an organization yet" notice |
| `multi-org@example.test` | Casey Multi Org | Owner in one mock organization and admin in another | Demonstrates the server-rendered organization switcher; changing organizations updates the page using a GET form |
| `platform-org-admin@example.test` | Jordan Platform Admin | Organization Admin with a separate platform-admin grant | Demonstrates that platform access comes from the backend platform-status response while organization navigation remains role-specific |
| `platform-admin@example.test` | Parker Platform | Platform Admin (`platformAdmin: true`) | Grants access to `/platform`; displays platform overview and tenant-boundary notice |

#### Step-by-step demonstration flows

1. **Public homepage (`/`)**:
   - Navigate to `http://127.0.0.1:3101`.
   - Observe the marketing headline, 6 platform feature cards, and navigation links ("Sign in", "Create account").
2. **Form validation and error handling (`/login`, `/register`)**:
   - Navigate to `/login`. Submit an empty form; observe the validation summary and field error highlights. Focus moves to email.
   - Enter an invalid email format (e.g. `invalid-email`); observe `"Enter a valid email address."`
   - Enter invalid credentials (e.g. `wrong@example.test` with any password); observe the mapped error `"Email or password is incorrect."`
3. **Successful registration flow (`/register`)**:
   - Navigate to `/register`. Enter a new name, unique email (e.g. `newuser@example.test`), and password.
   - Submit the form. The mock API issues a session cookie and the application redirects to `/workspace`.
   - Because the newly registered user has no assigned organizations, the page displays the account-level empty state: *"You are not a member of an organization yet."*
4. **Role-specific presentations (`/workspace`)**:
   - Sign in as `owner@example.test` with password `e2e-test-password`.
   - Note the role badge **Owner**, the organization name ("Orion Demo Organization"), and the full navigation menu.
   - Sign out and sign in as `manager@example.test`.
   - Note the role badge **Project Manager** (verifying that backend `manager` is displayed as Project Manager).
   - Sign out and sign in as `member@example.test`.
   - Note the simplified menu showing only Overview, My tasks, and Projects.
5. **Workspace routes (`/workspace/{projects,tasks,members,teams,invitations,reports}`) & remaining placeholders**:
   - Inspect the implemented project, task, member, team, invitation, and report routes (`src/app/workspace/*`), plus remaining unimplemented views such as organization settings and platform directory. Both isolated PostgreSQL test databases verified migrations `0001`–`0008`; live Express HTTP-to-PostgreSQL coverage remains unverified.
6. **Platform Administrator boundary (`/platform`)**:
   - Sign in as a regular user (e.g. `member@example.test`) and attempt to navigate to `/platform`.
   - Observe the 403 "Access denied" page with a link to return to the workspace.
   - Sign out and sign in as `platform-admin@example.test`.
   - Navigate to `/platform`. Observe the verified platform status card and the explicit privacy boundary notice: *"This platform workspace does not load or display private tenant projects, tasks, or member records."*
7. **Responsive layout and mobile navigation**:
   - Resize the browser viewport to 375px width (or inspect with mobile device emulation).
   - Observe that the desktop sidebar is hidden and the `<MobileWorkspaceNavigation>` toggle button appears.
   - Click the button to toggle the drawer open (`aria-expanded="true"`) and closed (`aria-expanded="false"`).
8. **Sign-out**:
   - Open the user menu in the top right header (`<details class="user-menu">`) and click Sign out. The application sends a sign-out request. On confirmed success, the session is ended and the user returns to the login page. If server-side revocation cannot be confirmed, the application clears its in-memory authentication state, performs a fresh session check, and does not claim revocation succeeded.

*When finished, stop the processes in Terminal 1 and Terminal 2 with `Ctrl+C`.*

## Accessibility verification

The automated browser suite checks semantic landmarks, labelled fields, validation announcements and focus, keyboard-operable navigation, focus outlines, role navigation, organization selection, and layout fit at mobile (375px), tablet (768px), and desktop (1440px) widths. These checks do not establish full WCAG conformance. Learner-reported manual checks are documented separately and were not independently witnessed.

The 2026-12-02 verification run used Node.js 20.18.0 and npm 10.8.2 in the available isolated Windows process; a subsequent 2026-12-04 evidence README reports `22/22` unit tests, `54/54` mock-backed Playwright E2E passes, lint, build, DOM accessibility metrics, and `14` mock-backed screenshots under Node.js `v22.23.5` / npm `10.9.9` (see [`../docs/assessment-01/evidence/2026-12-04-a01-remaining-evidence/README.md`](../docs/assessment-01/evidence/2026-12-04-a01-remaining-evidence/README.md)). The raw Playwright output log for that reported 54-pass run was not located; the captured 2026-12-02 log records `53/53` mock-backed passes. The linked evidence includes learner-reported manual screen-reader and 200% zoom/reflow checks; independent witnessing and full WCAG evaluation remain pending.

## Known backend & verification limitations

While the frontend implements screens for projects, tasks, members, teams, invitations, and analytics reports against API contracts, organization settings, ownership transfers, a platform organization directory, and platform operations remain unimplemented. Automated frontend verification (`npm run test`, `npm run lint`, and Playwright E2E against `frontend/e2e/mock-api-server.mjs`) does not test live backend authorization or Express HTTP-to-PostgreSQL behavior. Separate PostgreSQL service-level tests verified migrations `0001`–`0008`; they do not establish live Express HTTP-to-PostgreSQL coverage. Client-side role presentation is not a security boundary.

For the A01 architecture walkthrough and limitations, see [the A01 demonstration guide](../docs/assessment-01/A01_DEMONSTRATION_GUIDE.md). The 54 Playwright passes are mock-backed; 14 mock-backed screenshots were recorded but are not included in this source publication.
