# A01 Accessibility Verification Findings (`2026-12-04`)

- **Method:** Headless Google Chrome via Playwright DOM inspection, real `Tab` keyboard traversal, computed `:focus-visible` style inspection (`outlineWidth`/`outlineStyle`/`boxShadow`), label/ARIA attribute checking, heading-level sequencing, and computed text-vs-background WCAG luminance ratios across all 14 rendered views (against [`audit-results.json`](audit-results.json), **mock-backed**, dev mode `1280x800` & `375x812`).
- **Scope Caveat:** These automated/scripted browser checks verify DOM structure, keyboard focusability, labels, and CSS contrast tokens cleanly across every A01 and newer workspace route, **but they do NOT constitute full WCAG 2.1/2.2 AA conformance**. Separately, on `2026-12-04`, the learner reported passing manual Windows Narrator, keyboard, `200%` browser zoom, and `~395px` responsive mobile navigation checks ([`manual-accessibility-results.txt`](../2026-12-04-a01-manual-accessibility/manual-accessibility-results.txt)); those manual results are learner-reported (not independently witnessed), the five supporting screenshots are visual evidence only, and dynamic mutation/conflict-banner announcements plus high-contrast OS mode remain outstanding (A01 remains **PARTIAL**).

## 1. Per-Route Findings Summary (`14 / 14` Views Audited)

| Date | Route | Role | Status / Mode | Headings (`h1` / Skips) | Form Labels (`unlabeled / total`) | Tab Stops & Focus Rings Missing | Computed Dark-Canvas Contrast Failures (`< 4.5:1` / `3:1`) |
|---|---|---|---|---|---|---|---|
| `2026-12-04` | `/login` | Unauthenticated | Mock-backed | `1` (`"Welcome back"`), `0` skips | `0 / 2` unlabeled | `6` stops, `0` missing (`aria-invalid="true"` + focus ring verified on invalid submit) | `0` |
| `2026-12-04` | `/register` | Unauthenticated | Mock-backed | `1` (`"Create your account"`), `0` skips | `0 / 3` unlabeled | `6` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace` | `admin` | Mock-backed | `1` (`"Welcome, Alex Admin"`), `0` skips | `0 / 0` | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace` | `manager` | Mock-backed | `1` (`"Welcome, Morgan Manager"`), `0` skips | `0 / 0` | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace` | `member` | Mock-backed | `1` (`"Welcome, Mina Member"`), `0` skips | `0 / 0` | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/platform` | `platform_admin` | Mock-backed | `1` (`"Platform overview"`), `0` skips | `0 / 0` | `5` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace?organizationId=organization-second` | `admin` (switched) | Mock-backed | `1` (`"Welcome, Casey Multi Org"`), `0` skips | `0 / 1` unlabeled | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace/projects` | `owner` | Mock-backed | `1` (`"Orion Demo Organization projects"`), `0` skips | `0 / 6` unlabeled | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace/tasks` | `owner` | Mock-backed | `1` (`"Orion Demo Organization tasks"`), `0` skips | `0 / 12` unlabeled | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace/members` | `owner` | Mock-backed | `1` (`"Orion Demo Organization directory"`), `0` skips | `0 / 5` unlabeled | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace/teams` | `owner` | Mock-backed | `1` (`"Orion Demo Organization directory"`), `0` skips | `0 / 5` unlabeled | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace/invitations` | `owner` | Mock-backed | `1` (`"Orion Demo Organization invitations"`), `0` skips | `0 / 4` unlabeled | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace/reports` | `owner` | Mock-backed | `1` (`"Orion Demo Organization analytics"`), `0` skips | `0 / 0` | `7` stops, `0` missing | `0` |
| `2026-12-04` | `/workspace` (`375x812`) | `owner` | Mock-backed | `1` (`"Welcome, Avery Owner"`), `0` skips | `0 / 0` | `8` stops (via expanded mobile nav), `0` missing | `0` |

## 2. Specific Technical Observations

- **Keyboard Navigation & Focus Indicators:** `frontend/src/app/globals.css` styles `:focus-visible` outlines (`outline: 3px solid #fff` or `#69d4c2`) across links, form fields, selects, buttons, `<summary>` disclosure, and nav items. Zero visible-focus omissions were observed on application controls during `Tab` sweeps. (*Note:* In Next.js `next dev`, Next's injected `<nextjs-portal>` dev overlay button can appear in the tab order; production `next build` omits it.)
- **Form Labels & Validation Announcements:** All `38` visible form inputs/selects/textareas across all routes had programmatic labels (`label[for]`, wrapping `label`, or `aria-label`). Invalid form submission on `/login` renders `role="alert"` summary (`aria-label="Form validation errors"`), marks invalid inputs `aria-invalid="true"` with `aria-describedby`, and focuses the first invalid control.
- **Heading Hierarchy:** Every audited route exposes `<main>` plus one `<h1>` (`#workspace-title` or auth title) and monotonically structured `<h2>` / `<h3>` subsections (`0` skipped levels).
- **Contrast Tokens:** Theme CSS variables in `globals.css` (`--bg: #0b1020`, radial top stop `#203655`, `--surface: #152039`, `--text: #edf2ff`, `--muted: #a4b0c7`, `--accent: #69d4c2`) tested against worst-case `#203655` and card surfaces yielded `0` contrast failures across sampled visible text and interactive controls.
- **Remaining Accessibility Limitations:** Dynamic screen-reader announcements for project/task/invitation mutations (`notice-success`, `409` conflict banners) are not explicitly documented as tested, contrast verification in high-contrast OS modes remains outstanding, and the `2026-12-04` manual checks are learner-reported without independent witnessing.

## 3. Learner-Reported Manual Accessibility Results (`2026-12-04`, Distinct from Automated Checks)

- **Results Record:** [`../2026-12-04-a01-manual-accessibility/manual-accessibility-results.txt`](../2026-12-04-a01-manual-accessibility/manual-accessibility-results.txt)
- **Reported Coverage:** Windows Narrator and keyboard checks reported passed across Homepage, Login, Registration, Owner workspace, Member workspace, Organization switching, Workspace modules, and Platform access-denied page; `200%` browser zoom reported passed across Homepage, Login, Registration, Owner workspace, Organization switching, Projects, Tasks, Members, Teams, Invitations, Reports, Platform access-denied page, and Member workspace; responsive mobile navigation checked at approximately `395px`.
- **Supporting Screenshots (Visual Evidence Only):**
  - [`../2026-12-04-a01-manual-accessibility/screenreader-login-errors.png`](../2026-12-04-a01-manual-accessibility/screenreader-login-errors.png)
  - [`../2026-12-04-a01-manual-accessibility/screenreader-mobile-nav-expanded.png`](../2026-12-04-a01-manual-accessibility/screenreader-mobile-nav-expanded.png)
  - [`../2026-12-04-a01-manual-accessibility/zoom200-auth-forms.png`](../2026-12-04-a01-manual-accessibility/zoom200-auth-forms.png)
  - [`../2026-12-04-a01-manual-accessibility/zoom200-owner-tasks.png`](../2026-12-04-a01-manual-accessibility/zoom200-owner-tasks.png)
  - [`../2026-12-04-a01-manual-accessibility/zoom200-organization-switch.png`](../2026-12-04-a01-manual-accessibility/zoom200-organization-switch.png)
- **Qualifications:** These are learner-reported results and were not independently witnessed. The screenshots are visual supporting evidence only and do not independently prove Windows Narrator announcements or dynamic state-change announcements. These checks do not establish a complete WCAG audit or accessibility conformance, and A01 remains **PARTIAL**.
