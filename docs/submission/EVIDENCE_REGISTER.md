# WorkSphere Submission Evidence Register

**Evidence snapshot:** 2026-12-07 expanded production walkthrough, based on owner-reported manual checks.

## Evidence levels

| Level | Meaning |
|---|---|
| Source inspected | Implementation exists; runtime behavior is not established |
| Automated test passed | A named test actually ran and passed; scope depends on mocks and environment |
| User-reported production test | Project owner reported or showed a manual production result |
| Independently production tested | Production test independently executed with raw evidence retained |

Do not combine these levels. Results below are owner-reported/manual, not independently reproduced by this register.

## Production environment

- Frontend: https://worksphere-saas-eight.vercel.app
- Backend: https://worksphere-api-0cmh.onrender.com
- Readiness endpoint: https://worksphere-api-0cmh.onrender.com/api/v1/health/ready
- Owner-reported readiness response: ready; PostgreSQL and authentication reported healthy.

## Expanded 13-workflow production verification

| # | Workflow | Result | Evidence level | Scope / caveat |
|---:|---|---|---|---|
| 1 | Team creation | PASS | User-reported production test | Production Verification Team created |
| 2 | Invitation creation | PASS | User-reported production test | Pending invitation created with Manager role and expiry. A token appeared in a screenshot; revoke/expire it and never include it in submission material |
| 3 | Invitation acceptance | PASS | User-reported production test | Second account Kittu joined with Project Manager membership |
| 4 | Organization member role change | PASS | User-reported production test | Kittu changed from Manager to Member; distinct from team-level role |
| 5 | Milestone creation | PASS | User-reported production test | Production Verification Milestone created |
| 6 | Project editing | PASS | User-reported production test | Project renamed to WorkSphere Production Test Updated; success message shown |
| 7 | Task priority and assignee update | PASS | User-reported production test | Priority set to High and assignee set to Kittu; status was In Progress |
| 8 | Task comment | PASS | User-reported production test | Owner confirmed comment creation; screenshot not retained here |
| 9 | Task activity history | PASS (basic) | User-reported production test | Feed showed task.created (v1) and task.updated (v2); field-level change detail is not established |
| 10 | Project attachment upload/download | FAIL | User-reported production test | Upload showed “Uploads are temporarily unavailable. Please try again later.” No successful upload; download not verified |
| 11 | Task attachment upload/download | FAIL | User-reported production test | Same unavailable message; no successful upload; download not verified |
| 12 | Project archive | PASS | User-reported production test | Project disappeared from active projects; restore/unarchive not tested |
| 13 | Persistence after refresh/re-login | PASS with scope limitation | User-reported production test | Session survived refresh; after logout/re-login, owner, Kittu, Production Verification Team and Kittu’s team role Lead remained. Task visibility after archive was blocked by archived parent project; project/task persistence was not separately isolated |

**Summary: 11 PASS and 2 FAIL.** This is a count of 13 owner-reported workflow checks, not a score or independent verification. Both attachment upload workflows failed; downloads remain unverified.

## Authentication smoke tests

The project owner also reported six production scenarios passed:
1. Register a new account.
2. Login with the new account.
3. Refresh workspace and confirm session persists.
4. Logout and verify protected-page redirect.
5. Incorrect password is rejected.
6. Another user's workspace access is prevented.

These remain user-reported manual checks unless raw browser traces, HTTP transcripts, or independent test logs are retained.

## Earlier production observations

| Area | Observation | Evidence level |
|---|---|---|
| Login and workspace | Deployed login page and authenticated workspace loaded | User-reported production test |
| Backend readiness | Ready status; PostgreSQL and authentication healthy | User-reported production test |
| Organization and project | Organization and project created and displayed | User-reported production test |
| Reports | Analytics reporting displayed an unavailable message | User-reported production test |
| Organization settings | Observed unavailable | User-reported production test |
| Ownership transfer | Observed unavailable | User-reported production test |
| Invitation delivery | Email delivery not enabled; token sharing is manual | User-reported production observation |

## Automated test evidence and limits

A prior read-only Codex audit report recorded 31 frontend tests passed, 89 focused backend tests passed, backend syntax/check passed, and frontend lint passed. The report described these as database-free, mock-backed, temporary-file, or loopback-server tests as applicable. It did not independently exercise production data or prove live analytics, workers, external delivery, or attachment storage. Re-run commands and retain fresh logs before presenting these totals as current.

The assessment tracker also contains historical records for backend unit, analytics, worker, and isolated PostgreSQL migration tests. Cross-check exact logs/artifacts and the current revision before using those totals in a formal score.

## Remaining production limitations and unverified scope

- Project and task attachment uploads failed in the tested production session; downloads consequently remain unverified.
- Analytics reporting was observed unavailable.
- Organization settings and ownership transfer were observed unavailable.
- Invitation email delivery is not enabled; token sharing is manual. Protect/revoke any token exposed in screenshots.
- Project archive was tested; restore/unarchive was not.
- Basic task activity entries were visible; field-level audit detail was not established.
- Persistence was confirmed for session, organization membership, team, and team role; project/task persistence was not separately isolated after re-login.
- Production verification is not endpoint-by-endpoint security certification, complete multi-tenant assurance, or a disaster-recovery test.

## Submission evidence rules

1. Preserve screenshots with date, workflow, and sanitized account context.
2. Never commit passwords, invitation tokens, cookies, database URLs, secret values, or private user data.
3. Keep source inspection, automated tests, owner-reported production tests, and independent production tests clearly separated.
4. Do not count source-code presence or mocked tests as verified production functionality.
5. Retain failures and limitations rather than hiding them.

## Attachment failure: read-only Render log diagnosis

Read-only Render application logs for service `worksphere-api` (service ID retained privately; not reproduced here) were queried for 2026-12-07 18:00–19:20 UTC. Two attachment-related events were present:

- 2026-12-07 18:53:36 UTC — component `attachments`, event `shared_rate_limit.unavailable`, safe error code `RATE_LIMIT_UNAVAILABLE`.
- 2026-12-07 18:55:37 UTC — same component, event, and safe error code.

Repository inspection of `backend/src/attachments/rate-limit.js` shows the upload rate limiter deliberately fails closed with HTTP 503 and `RATE_LIMIT_UNAVAILABLE` if its database-backed shared rate-limit query fails, times out, returns an invalid result, the pool is unavailable, or the bounded pending-query capacity is exhausted. The logger intentionally omits the underlying database exception. Therefore, the logs narrow the failure to the shared rate-limit gate but do **not** prove which of those underlying conditions occurred.

**Safe conclusion:** attachment uploads are being rejected before the upload flow can proceed because the shared rate-limit dependency is unavailable or returning an unusable result. Do not disable this gate, bypass the scanner, or switch to an in-memory permissive fallback in production.

**Next diagnostic step:** inspect the deployment's sanitized database-side error/availability telemetry and verify that the expected `worksphere_rate_limit.consume_rate_limit` function exists and is executable by the business API role. This should be done with read-only checks first. Do not run migrations, alter grants, or change production configuration without explicit approval and a tested rollback plan.
