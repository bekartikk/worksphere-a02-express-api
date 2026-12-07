# A01 Current-Build Visual & Accessibility Evidence Manifest (`2026-12-04`)

- **Capture Date:** `2026-12-04`
- **Runtime:** Node `v22.23.5`, npm `10.9.9`, Chrome (Playwright Chromium `channel: "chrome"`, headless)
- **Verification Mode:** **Mock-backed** (`frontend/e2e/mock-api-server.mjs` on port `4312` paired with Next.js `15.5.29` dev server on port `3102`, `NEXT_TELEMETRY_DISABLED=1`). **Not live-backend or live-database evidence.**

## 1. Visual Evidence Index (`screenshots/`)

| # | Screenshot | Date | Route | Role | Mode | Coverage Notes |
|---:|---|---|---|---|---|---|
| 1 | [`01-login-validation.png`](screenshots/01-login-validation.png) | `2026-12-04` | `/login` | Unauthenticated | Mock-backed | Empty-submit validation `role="alert"` banner, field errors, and email focus ring |
| 2 | [`02-register.png`](screenshots/02-register.png) | `2026-12-04` | `/register` | Unauthenticated | Mock-backed | Accessible Name/Email/Password labels and card layout |
| 3 | [`03-admin-workspace.png`](screenshots/03-admin-workspace.png) | `2026-12-04` | `/workspace` | `admin` (Organization Admin) | Mock-backed | Admin greeting, role badge, and admin navigation (`Overview`, `Projects`, `Tasks`, `Members`, `Invitations`, `Reports`) |
| 4 | [`04-manager-workspace.png`](screenshots/04-manager-workspace.png) | `2026-12-04` | `/workspace` | `manager` (Project Manager) | Mock-backed | Project Manager overview and explicit `Project Manager` role badge pill |
| 5 | [`05-member-workspace.png`](screenshots/05-member-workspace.png) | `2026-12-04` | `/workspace` | `member` (Member) | Mock-backed | Simplified Member navigation (`Overview`, `Projects`, `My tasks`, `Teams`) |
| 6 | [`06-platform-admin-workspace.png`](screenshots/06-platform-admin-workspace.png) | `2026-12-04` | `/platform` | `platform_admin` | Mock-backed | Platform overview & explicit tenant-data boundary notice |
| 7 | [`07-organization-switching.png`](screenshots/07-organization-switching.png) | `2026-12-04` | `/workspace?organizationId=organization-second` | `multi-org` (`admin` on second org) | Mock-backed | Accessible GET organization switcher updating active org to `Second Demo Organization` |
| 8 | [`08-projects-workspace.png`](screenshots/08-projects-workspace.png) | `2026-12-04` | `/workspace/projects` | `owner` | Mock-backed | Active project list (`Seeded Roadmap`), project create form, detail/milestone panels |
| 9 | [`09-tasks-workspace.png`](screenshots/09-tasks-workspace.png) | `2026-12-04` | `/workspace/tasks` | `owner` | Mock-backed | Project filter, create task form, task list (`v1` indicator), inline controls, comments & activity |
| 10 | [`10-members-workspace.png`](screenshots/10-members-workspace.png) | `2026-12-04` | `/workspace/members` | `owner` | Mock-backed | Organization member roster table (`Avery Owner`, `Morgan Manager`, `Mina Member`) + teams view |
| 11 | [`11-teams-workspace.png`](screenshots/11-teams-workspace.png) | `2026-12-04` | `/workspace/teams` | `owner` | Mock-backed | Delivery teams list (`Platform Team`), create team form, and team membership panel |
| 12 | [`12-invitations-workspace.png`](screenshots/12-invitations-workspace.png) | `2026-12-04` | `/workspace/invitations` | `owner` | Mock-backed | Organization invitation creation form, issued invitations list, and token acceptance card |
| 13 | [`13-reports-unavailable-state.png`](screenshots/13-reports-unavailable-state.png) | `2026-12-04` | `/workspace/reports` | `owner` | Mock-backed | Mock `503 ANALYTICS_UNAVAILABLE` response rendered cleanly with `"No fabricated metrics are displayed."` |
| 14 | [`14-mobile-workspace-375px.png`](screenshots/14-mobile-workspace-375px.png) | `2026-12-04` | `/workspace` (`375x812`) | `owner` | Mock-backed | Mobile layout at `375px` width with expandable `MobileWorkspaceNavigation` toggled open |

## 2. Accessibility & Walkthrough Artifacts

- Automated accessibility findings report: [`ACCESSIBILITY_FINDINGS.md`](ACCESSIBILITY_FINDINGS.md) (raw DOM/focus/contrast metrics in [`audit-results.json`](audit-results.json); automated checks do not establish complete WCAG 2.1/2.2 AA conformance)
- Learner-reported manual accessibility results (`2026-12-04`, distinct from the automated checks above; not independently witnessed):
  - Results log: [`../2026-12-04-a01-manual-accessibility/manual-accessibility-results.txt`](../2026-12-04-a01-manual-accessibility/manual-accessibility-results.txt) (Windows Narrator, keyboard, `200%` browser zoom, and `~395px` responsive mobile navigation checks)
  - Supporting screenshots (visual supporting evidence only; do not independently prove Narrator or dynamic state-change announcements):
    - [`../2026-12-04-a01-manual-accessibility/screenreader-login-errors.png`](../2026-12-04-a01-manual-accessibility/screenreader-login-errors.png)
    - [`../2026-12-04-a01-manual-accessibility/screenreader-mobile-nav-expanded.png`](../2026-12-04-a01-manual-accessibility/screenreader-mobile-nav-expanded.png)
    - [`../2026-12-04-a01-manual-accessibility/zoom200-auth-forms.png`](../2026-12-04-a01-manual-accessibility/zoom200-auth-forms.png)
    - [`../2026-12-04-a01-manual-accessibility/zoom200-owner-tasks.png`](../2026-12-04-a01-manual-accessibility/zoom200-owner-tasks.png)
    - [`../2026-12-04-a01-manual-accessibility/zoom200-organization-switch.png`](../2026-12-04-a01-manual-accessibility/zoom200-organization-switch.png)
  - Remaining gaps: dynamic screen-reader announcements for project/task/invitation mutations and conflict banners are not explicitly documented as tested, high-contrast OS mode remains outstanding, and these checks do not establish a complete WCAG audit or accessibility conformance (A01 remains **PARTIAL**).
- Rehearsable 5-minute learner walkthrough: [`LEARNER_ARCHITECTURE_WALKTHROUGH.md`](LEARNER_ARCHITECTURE_WALKTHROUGH.md)
- Historical `2026-12-04` verification summary: Node `v22.23.5` / npm `10.9.9` (`22/22` frontend unit tests, ESLint clean, configured Next.js build, `54/54` reported Playwright mock E2E, `222/222` backend unit, `23/23` Python analytics tests, `8/8` repo contract tests). The raw Playwright output for the reported 54-pass run was not located; the captured 2026-12-02 run records 53/53 mock-backed passes. Raw console/test logs are not included in this submission snapshot. Current release-gate results are recorded separately in the repository README and assessment tracker.
