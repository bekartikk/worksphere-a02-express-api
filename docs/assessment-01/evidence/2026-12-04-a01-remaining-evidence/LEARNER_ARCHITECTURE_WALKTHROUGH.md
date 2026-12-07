# A01 Five-Minute Learner Architecture Walkthrough Script

Use this concise 5-minute walkthrough to demonstrate and explain WorkSphere's architecture directly from source files during assessment review.

---

## Minute 0:00–1:00 — Next.js App Router Structure (Server vs Client Boundaries)

- **Show:** [`frontend/src/app/`](../../../../frontend/src/app/layout.tsx) routes (`/`, `/login`, `/register`, `/platform`, `/workspace`, `/workspace/projects`, `/workspace/tasks`, `/workspace/members`, `/workspace/teams`, `/workspace/invitations`, `/workspace/reports`) and [`frontend/src/lib/workspace-page-data.ts`](../../../../frontend/src/lib/workspace-page-data.ts).
- **Explain:**
  - Every workspace page (`/workspace`, `/workspace/*`, `/platform`) is an **async React Server Component**.
  - Before rendering any HTML, `resolveWorkspacePageContext()` calls `getRequestUser()`, `getRequestOrganizations()`, and `getRequestPlatformAdminStatus()` (`server-only` in `src/lib/server-auth.ts`) forwarding the HTTP-only session cookie cleanly and calling `redirect('/login?returnTo=...')` if unauthenticated.
  - Client Components (`"use client"`) live only at interactive leaves: [`AuthForm`](../../../../frontend/src/components/auth-form.tsx), `SignOutButton`, `MobileWorkspaceNavigation`, and the workspace interactive panels (`ProjectsWorkspace`, `TasksWorkspace`, etc.).

## Minute 1:00–2:00 — Role-Based Navigation & Backend Authorization Boundary

- **Show:** [`frontend/src/lib/workspace.mjs`](../../../../frontend/src/lib/workspace.mjs), [`frontend/src/components/workspaces/workspace-shell.tsx`](../../../../frontend/src/components/workspaces/workspace-shell.tsx), and [`backend/src/db/tenant-context.js`](../../../../backend/src/db/tenant-context.js).
- **Explain:**
  - The UI renders distinct layouts and role badges (`Owner`, `Admin`, `Project Manager` for stored role `manager`, `Member`, and `Platform Administrator`) purely as **presentation** — hiding links in React is never a security boundary.
  - Real authorization happens server-side in Express (`authenticate` middleware hashes the session cookie -> `withTenantContext` sets `app.current_session_token_hash`, checks `worksphere_auth.is_current_member(orgId)`, binds `app.current_organization_id` under PostgreSQL `FORCE ROW LEVEL SECURITY`) and role guards (`owner|admin|manager` vs `member`).
  - Also highlight `/platform`: `PlatformPage` verifies `platformAdmin` status separately and explicitly displays **zero private tenant project/task/member data**.

## Minute 2:00–3:00 — Shared Same-Origin API Client & HTTPS Rewrite

- **Show:** [`frontend/next.config.ts`](../../../../frontend/next.config.ts) and [`frontend/src/lib/api.mjs`](../../../../frontend/src/lib/api.mjs).
- **Explain:**
  - The browser only ever calls same-origin `/api/v1/*` routes (`credentials: "same-origin"`, `cache: "no-store"`), keeping `HttpOnly`, `SameSite=Lax` (`__Host-worksphere_session` in prod/test) off `localStorage` and free from cross-origin cookie exposure.
  - `next.config.ts` rewrites `/api/v1/:path*` to `WORKSPHERE_API_ORIGIN` on the server and **fails closed** during production builds if `WORKSPHERE_API_ORIGIN` is unset or non-HTTPS.
  - `api.mjs` validates response shapes defensively (`validateUser`, `readJson`), translates error codes via a fixed `SAFE_MESSAGES` lookup (preventing raw backend/DB errors from leaking into UI banners), and preserves `currentVersion` on `ApiError` for conflict recovery.

## Minute 3:00–4:00 — Optimistic Concurrency (`409 TASK_VERSION_CONFLICT`) Handling

- **Show:** `handlePatchTask` in [`frontend/src/components/workspaces/tasks-workspace.tsx`](../../../../frontend/src/components/workspaces/tasks-workspace.tsx#L188-L215) and `updateTask` in [`backend/src/tasks/service.js`](../../../../backend/src/tasks/service.js).
- **Explain:**
  - Every task modification (`status`, `priority`, `assigneeUserId`) sends `expectedVersion: task.version` (`PATCH /api/v1/organizations/:orgId/tasks/:taskId`).
  - In the backend transaction, the row is locked (`FOR UPDATE`) and its current `version` checked before updating. If another user modified the task first, PostgreSQL rolls back cleanly (zero outbox/SSE emissions!) and Express returns HTTP `409` with `code: "TASK_VERSION_CONFLICT"`.
  - In the UI (`tasks-workspace.tsx` lines `203`–`205`), catching `error.code === "TASK_VERSION_CONFLICT"` displays the safe conflict banner (`"This task changed since you opened it. Reload and try again. Refreshing latest version…"`) and immediately calls `refreshTasks(selectedProjectId)` to fetch fresh authoritative state.

## Minute 4:00–5:00 — Verification Evidence & Remaining Infrastructure Limits

- **Summarize Honestly:**
  - **What is verified on current build (`2026-12-04`, Node `v22.23.5` / npm `10.9.9`):**
    - `22` frontend unit tests, ESLint (`0` errors), configured Next.js production build (`WORKSPHERE_API_ORIGIN=https://...`), `54` Playwright mock-E2E specs, `14` current-build screenshots + DOM/focus/contrast audit across roles & subpages.
    - `222` Express DB-free HTTP/unit tests (`backend/`), `23` Python/FastAPI tests (`analytics-service/`), `5` worker queue/transport tests (`workers/`), `8` cross-service tenant-isolation & contract tests (`tests/`).
  - **What remains pending / honest limits:**
    - Automated E2E/visual captures use `frontend/e2e/mock-api-server.mjs` (not live DB); `/workspace/reports` shows an honest `503` unavailable analytics notice with zero fabricated metrics.
    - PostgreSQL migrations `0006`–`0008` await controlled live database validation; Redis 7+, `bullmq`/`ioredis`, live external webhooks, Docker Engine builds, GitHub remote push, and live **A14** hosting deployment remain pending.
