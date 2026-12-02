# Assignment 01 frontend evidence — 2026-12-02

## Scope and limits

This evidence records a frontend-only run against the local Playwright mock API. The test copy excluded dotenv files, and the test process received only an allowlisted environment. No backend, database, migration, Neon, or production service was contacted. The screenshots contain mock accounts/data and the Next.js development UI; they are not live integration evidence.

The suite and checks ran from an isolated copy of the current frontend source with the already-installed dependency tree. Runtime: Node.js 20.18.0 and npm 10.8.2. The documented Node.js 22.23.5/npm 10.9.9 baseline was unavailable in the command environment, so the results should be repeated under that baseline if required by the assessor.

## Results

| Check | Result | Command |
|---|---|---|
| Frontend unit tests | 20 passed, 0 failed, 0 skipped; exit 0 | `npm test` |
| Playwright E2E | 53 passed, 0 failed; exit 0 | `npm run test:e2e` |
| TypeScript | Passed; exit 0 | `node_modules/typescript/bin/tsc --noEmit --incremental false` |
| ESLint | Passed; exit 0 | `npm run lint` |
| Production build | Passed; exit 0 | `npm run build` with `WORKSPHERE_API_ORIGIN=https://example.invalid` |
| Diff whitespace check | Passed; exit 0 after the approved documentation update | `git diff --check` |

The E2E runner reported its mock API and Next.js server stopped and their configured local ports closed. The screenshots were captured by that passing run.

The folder also retains two earlier failed browser-launch logs and one earlier lint log. Those attempts were not counted as passing: the first lacked Chrome discovery paths, the next launched Chrome with an unsuitable isolated Windows profile environment, and the first lint scanned generated Playwright transform files. The final browser run used the installed system Chrome with the user's standard Windows profile paths; the generated transform cache was removed from the isolated copy before the final lint pass.

## Screenshot run

The passing suite saved 29 screenshots under [`run-2026-12-02T06-19-48-683Z-34340`](run-2026-12-02T06-19-48-683Z-34340/):

- Login and registration at mobile, tablet, and desktop widths; login error and validation states; registration validation.
- Owner, Organization Admin, Project Manager, Member, and Platform Administrator workspaces at all three widths.
- Mobile user disclosure, organization switching at all three widths, and platform access denial.

Test output is in `frontend-unit-tests.txt`, `frontend-e2e-tests.txt`, `typescript-check.txt`, `eslint.txt`, and `production-build.txt`. Earlier failed attempts are preserved in files whose names identify them as failures.

## A01 source evidence

- App Router pages: `frontend/src/app/`
- Server-side session and role checks: `frontend/src/lib/server-auth.ts`, `frontend/src/app/workspace/page.tsx`, `frontend/src/app/platform/page.tsx`
- Auth form and provider: `frontend/src/components/auth-form.tsx`, `frontend/src/components/auth-provider.tsx`
- Shared and mobile workspace navigation: `frontend/src/components/workspaces/workspace-shell.tsx`, `frontend/src/components/workspaces/mobile-workspace-navigation.tsx`
- Role presentation dispatch: `frontend/src/components/workspace-home.tsx`, `frontend/src/components/workspaces/`
- Automated browser coverage: `frontend/e2e/auth.spec.ts`

Mock assertions verify frontend presentation and route behavior only. They do not prove backend authorization, tenant isolation, live cookies, or database behavior.

## Official rubric status

The official “Assessment 01 – Frontend architecture” section supplied in the conversation has been cross-referenced in docs/assessment-01/A01_OFFICIAL_CROSSWALK.md. The crosswalk maps objective, implementation checklist, acceptance criteria, and evidence/deliverables to current source, tests, and dated evidence. It distinguishes mock-backed frontend testing from the manual live authentication flow and records remaining completion actions; it does not claim A01 is complete.

## Manual accessibility follow-up

The 2026-12-02 work added automated semantic, label, keyboard, focus, announcement, navigation, and responsive assertions, and the learner later reported the manual checks listed in a separate section below. A source-level calculation for selected CSS pairs gave contrast ratios of 16.90:1 for text/page background, 7.41:1 for muted/surface text, 9.09:1 for accent/surface text, 9.55:1 for button text/accent, and 10.59:1 for error/surface text. The brightest declared gradient stop was also checked for the sampled text colors (minimum sampled ratio 5.59:1). These are selected color pairs, not a whole-interface contrast audit; disabled opacity, translucent overlays, screenshots, and every component state were not exhaustively measured. Manual verification remains incomplete for unreported roles/routes and organization switching; the learner-reported checks below do not establish full WCAG conformance. The historical 2026-12-01 spot checks are not a full WCAG audit.

### Current-build manual attempt — 2026-12-02

An attempt was made to open the locally started current frontend in Google Chrome at `http://127.0.0.1:3101`. Chrome reported `ERR_CONNECTION_TIMED_OUT` before any WorkSphere page rendered. For that Codex-run attempt, no accessibility criterion was tested: login, registration, all four role workspaces, mobile navigation/organization switching, keyboard/focus/tab order, accessible names, Narrator announcements, zoom/reflow/overflow, contrast, and mobile menu state are all **NOT TESTED**. No screenshot was captured and no application accessibility defect was confirmed. The local servers were stopped after the attempt. This is an environment/browser reachability failure, not a passing manual review; automated mock tests and historical 2026-12-01 spot checks remain distinct evidence.

### Separately user-reported manual checks — 2026-12-02

The learner reported the following results after the browser timeout described above. They are recorded as user-reported, not independently observed. No screenshots or recordings for these checks were supplied.

| Screen/check | Result | Scope/evidence limitation |
|---|---|---|
| Homepage keyboard navigation | **PASS — 3 checks** | Homepage only |
| Login keyboard navigation and validation | **PASS — 4 checks** | Login only |
| Registration keyboard navigation and validation | **PASS — 4 checks** | Registration only |
| Owner workspace keyboard/focus, desktop overflow, and mobile navigation | **PASS — 4 checks** | Owner workspace only |
| Windows Narrator | **PASS** | Page/check scope not fully specified |
| 200% zoom and reflow | **PASS** | Page/check scope not fully specified |
| Contrast | **PASS** | Pages, sample pairs, and method not specified |

Organization Admin, Project Manager, Member, and Platform Administrator manual checks remain unreported. Organization-switching accessibility remains unverified. These checks do not establish full WCAG conformance.