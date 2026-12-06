# Evidence index

Paths below are repository-relative. Existing evidence is referenced in place and has not been copied into this package. Test counts and results are reported as recorded in the source evidence; no tests or external checks were run while preparing this index.

## A01 — Frontend architecture

- Current-build manifest, mock-backed scope, 14 screenshots, and recorded 22 unit / 54 Playwright results: `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\README.md`
- Automated accessibility method, findings, and manual-test limitations: `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\ACCESSIBILITY_FINDINGS.md`
- Raw audit data: `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\audit-results.json`
- Learner architecture walkthrough script: `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\LEARNER_ARCHITECTURE_WALKTHROUGH.md`
- December 4 learner-reported manual accessibility results (Windows Narrator, keyboard, 200% browser zoom, and ~395 px responsive mobile navigation; not independently witnessed):
  - `docs\assessment-01\evidence\2026-12-04-a01-manual-accessibility\manual-accessibility-results.txt`
  - `docs\assessment-01\evidence\2026-12-04-a01-manual-accessibility\screenreader-login-errors.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-manual-accessibility\screenreader-mobile-nav-expanded.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-manual-accessibility\zoom200-auth-forms.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-manual-accessibility\zoom200-owner-tasks.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-manual-accessibility\zoom200-organization-switch.png`
- Current mock-backed screenshots:
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\01-login-validation.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\02-register.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\03-admin-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\04-manager-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\05-member-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\06-platform-admin-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\07-organization-switching.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\08-projects-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\09-tasks-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\10-members-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\11-teams-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\12-invitations-workspace.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\13-reports-unavailable-state.png`
  - `docs\assessment-01\evidence\2026-12-04-a01-remaining-evidence\screenshots\14-mobile-workspace-375px.png`
- Preserved frontend test-result files:
  - `docs\assessment-01\evidence\test-results\frontend-unit-tests.txt`
  - `docs\assessment-01\evidence\test-results\frontend-e2e-tests.txt`
  - `docs\assessment-01\evidence\test-results\frontend-lint.txt`
  - `docs\assessment-01\evidence\test-results\frontend-build.txt`
- Historical review report and outputs (not raw proof of the 2026-12-04 counts):
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\README.md`
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\frontend-unit-tests.txt`
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\frontend-e2e-tests.txt`
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\eslint.txt`
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\production-build.txt`
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\typescript-check.txt`
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\chrome-e2e-smoke.txt`
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\frontend-e2e-tests-chrome-discovery-failure.txt` (failed attempt)
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\frontend-e2e-tests-browser-env-failure.txt` (failed attempt)
  - `docs\assessment-01\evidence\2026-12-02-a01-final-review\eslint-transform-cache-failure.txt` (failed attempt)
- Official A01 crosswalk: `docs\assessment-01\A01_OFFICIAL_CROSSWALK.md`
- A01 frontend implementation: `frontend\src\app\`, `frontend\src\components\`, and `frontend\src\lib\`

**Evidence limits:** The 2026-12-04 automated summary, 14 screenshots, and Playwright coverage are mock-backed. Separately, on 2026-12-04, the learner reported passing Windows Narrator, keyboard, 200% browser zoom, and ~395 px responsive mobile navigation checks (`manual-accessibility-results.txt` and five screenshots); these results are learner-reported and not independently witnessed, screenshots are visual supporting evidence only and do not prove Narrator or dynamic state-change announcements, and dynamic screen-reader announcements for project/task/invitation mutations and conflict banners plus high-contrast OS mode remain outstanding. Historical 2026-12-01 manual spot checks are not verified current-build evidence, and their exact date is unconfirmed. No full WCAG audit or accessibility conformance claim is made; A01 remains **PARTIAL**.

## A02 — Express API and A04 — Authentication/RBAC

- Express app and routes: `backend\src\app.js`, `backend\src\routes\`
- Gateway auth proxy: `backend\src\gateway\auth-proxy.js`
- Separate Auth Service: `backend\src\auth-service\app.js`, `backend\src\auth-service\config.js`, `backend\src\auth-service\server.js`
- Session, authentication, and tenant-context foundations: `backend\src\auth\sessions.js`, `backend\src\middleware\authenticate.js`, `backend\src\db\tenant-context.js`, `backend\src\db\transactions.js`
- HTTP and auth unit tests: `backend\test\unit\a02-http-routes.test.js`, `backend\test\unit\auth.test.js`, `backend\test\unit\transactions.test.js`
- PostgreSQL service-level evidence for A02/A04: `docs\assessment-02-04\2026-12-04-postgres-validation.md`
- Exact passing integration-test sources:
  - `backend\test\integration\task-management.integration.test.js`
  - `backend\test\integration\transactions.integration.test.js`
  - `backend\test\integration\invitations-teams.integration.test.js`

The three database suites are service-level tests against the isolated databases described in the report. Live Express HTTP-to-PostgreSQL feature-route coverage and broader authentication/security validation remain unverified.

## A03 — PostgreSQL data model

- PostgreSQL 17.12 validation report, database identities, migration/checksum verification, and test results: `docs\assessment-02-04\2026-12-04-postgres-validation.md`
- Preserved isolated local test databases named in the report:
  - `worksphere_task_test_6e9842fe97e842998b577bb66c37dd5b`
  - `worksphere_invite_team_test_7c6d57e05e1c420fa1de5ae24a61f24b`
- Verified migration files:
  - `database\migrations\0001_identity_and_tenants.sql`
  - `database\migrations\0002_membership_access_policies.sql`
  - `database\migrations\0003_global_user_sessions.sql`
  - `database\migrations\0004_secure_runtime_access.sql`
  - `database\migrations\0005_organization_discovery_platform_admin.sql`
  - `database\migrations\0006_task_management.sql`
  - `database\migrations\0007_organization_invitations_and_teams.sql`
  - `database\migrations\0008_fix_accept_invitation_returning.sql`
- Passing suite source files: `backend\test\integration\task-management.integration.test.js`, `backend\test\integration\transactions.integration.test.js`, and `backend\test\integration\invitations-teams.integration.test.js`

The report records all eight migrations verified on both isolated local test databases with matching names and checksum prefixes, plus one pass in each of the three named integration suites. These are not production databases. A03 remains PARTIAL; later migrations 0009/0010 and additional requirements remain outstanding.

## A05 — Python processing; A06 — FastAPI analytics

- Python implementation and service API: `analytics-service\src\worksphere_analytics\`
- Service documentation: `analytics-service\README.md`
- Recorded test sources: `analytics-service\tests\test_processing.py`, `analytics-service\tests\test_api.py`, `analytics-service\tests\test_adapters.py`, `analytics-service\tests\test_cross_language_signing.py`
- Express analytics client and signing adapter: `backend\src\analytics\client.js`, `backend\src\analytics\signing.js`
- Node-side analytics integration/contract test: `backend\test\unit\analytics-integration.test.js`
- Testing strategy and test-tier distinctions: `tests\README.md`

The tracker records 23 pytest passes for the analytics-service suite. The adapter, Node HTTP checks, and signing-parity tests are source/contract evidence; live deployed Express-to-FastAPI, PostgreSQL, and Redis integration remains unverified. The 23-pass record is not an independent extra test count for each assessment.

## A07 — Workers and real-time updates; A08 — Integrations

- Worker implementation: `workers\src\`
- Worker documentation: `workers\README.md`
- Worker tests: `workers\test\jobs-and-workers.test.js`, `workers\test\webhook-transport.test.js`
- SSE test and implementation: `backend\test\unit\a07-realtime.test.js`, `backend\src\realtime\broker.js`
- Webhook/SSRF security foundations: `backend\src\integrations\security.js`, `backend\src\integrations\adapters.js`, `backend\test\unit\a08-integrations.test.js`
- Existing integration design notes: `docs\architecture\INTEGRATIONS.md`

Recorded results are five worker tests and three SSE tests. Redis/BullMQ and durable distributed infrastructure are unverified. A08 still lacks migration 0010, persistent integration secrets/configuration, and distributed replay protection.

## A09–A14 — Infrastructure, collaboration, CI, tests, API docs, deployment

- Docker configuration, Compose, and description: `infrastructure\docker\README.md`, `infrastructure\docker\compose.yml`, `infrastructure\docker\backend.Dockerfile`, `infrastructure\docker\analytics.Dockerfile`, `infrastructure\docker\frontend.Dockerfile`, `infrastructure\docker\workers.Dockerfile`
- Docker structural test: `tests\unit\a09-docker-config.test.js`
- Collaboration guidance/templates and ownership: `CONTRIBUTING.md`, `.github\PULL_REQUEST_TEMPLATE.md`, `.github\ISSUE_TEMPLATE\`, `.github\CODEOWNERS`
- Collaboration structural test: `tests\unit\a10-git-collaboration.test.js`
- CI/release workflow files: `.github\workflows\ci.yml`, `.github\workflows\release-gate.yml`
- CI workflow structural test: `tests\unit\a11-ci-workflows.test.js`
- Cross-tenant and test strategy evidence: `tests\README.md`, `tests\security\cross-tenant-boundary.test.js`
- API documentation and collection: `docs\api\README.md`, `docs\api\openapi.json`, `postman\README.md`, `postman\WorkSphere.postman_collection.json`
- API documentation structural test: `tests\unit\a13-api-docs.test.js`
- Deployment evidence: none verified; A14 remains **BLOCKED**. Docker files do not establish a successful Docker runtime/build or production deployment.

Current `main` branch publication to `origin/main` is verified read-only at commit `d3568953171ee0c60e68d03eb297f0da3584d4f1` (`refs/heads/main`). Broader remote collaboration history, successful remote CI/release execution, production deployment, live multi-service E2E, and deployed HTTPS Postman validation are not verified.

## A15 — Architecture and incident response

- Architecture overview and diagram source: `docs\architecture\OVERVIEW.md`
- Integration/security design: `docs\architecture\INTEGRATIONS.md`
- Incident runbooks: `docs\incident-reports\README.md`
- Incident reports: `docs\incident-reports\IR-2026-001-analytics-token-handoff-and-signing-parity.md`, `docs\incident-reports\IR-2026-002-sse-teardown-deadlock-and-timeout.md`
- Structural documentation test: `tests\unit\a15-architecture-incident-docs.test.js`

Production observability and telemetry/alerting hooks remain unverified.
