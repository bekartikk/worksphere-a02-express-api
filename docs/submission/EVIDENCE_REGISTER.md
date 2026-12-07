# WorkSphere Submission Evidence Register

**Evidence snapshot:** 2026-12-07 production walkthrough and repository records available at package preparation time.

## Evidence levels

| Level | Meaning |
|---|---|
| Source inspected | Relevant implementation exists in repository; runtime behavior is not established |
| Automated test passed | A named test was actually executed and passed; scope depends on its environment and mocks |
| User-reported production test | Project owner reported or showed a manual production result |
| Independently production tested | A production test was independently executed and its raw evidence retained |

Do not combine these levels or upgrade one to another.

## Production walkthrough

| Workflow | Evidence recorded | Level | Notes |
|---|---|---|---|
| Login page loads | User confirmed page loads | User-reported production test | Frontend reachable |
| Backend readiness | Screenshot showed `status: ready`, PostgreSQL and authentication OK | User-reported production test | Health endpoint response observed |
| Workspace loads | Screenshot showed authenticated workspace | User-reported production test | Workspace showed no organization before creation |
| Organization creation | Screenshot showed WorkSphere organization and Owner membership | User-reported production test | One organization visible |
| Project creation | Screenshot showed WorkSphere Production Test in project list/details | User-reported production test | One active project visible |
| Task creation | Screenshot showed created task and `task.created` activity | User-reported production test | Task appeared under project |
| Task status update | User replied “pass” after changing status | User-reported production test | No separate post-update screenshot retained in this register |
| Members directory | Screenshot showed owner member entry and Teams section with zero teams | User-reported production test | Directory loads; team creation not tested |
| Invitation page | Screenshots showed creation and acceptance forms | User-reported production test | Email delivery not enabled; no invitation sent |
| Reports | Screenshot showed “Analytics reporting is temporarily unavailable” | User-reported production test | Observed unavailable |
| Organization settings | Organization dashboard showed unavailable | User-reported production test | Observed unavailable |
| Ownership transfer | Organization dashboard showed unavailable | User-reported production test | Observed unavailable |

## Previously reported authentication checks

The project owner reported all six production scenarios passed. See [production authentication smoke-test record](../deployment/2026-12-07-production-auth-smoke-tests.md).

1. Register new account.
2. Login with new account.
3. Refresh workspace and confirm session persists.
4. Logout and verify protected-page redirect.
5. Incorrect password is rejected.
6. Another user's workspace access is prevented.

These remain user-reported manual checks unless a raw browser trace, HTTP transcript, or independent test log is retained.

## Outstanding production verification

| Workflow | Status |
|---|---|
| Team creation | Not tested |
| Invitation creation | Not tested end-to-end |
| Invitation acceptance using second account | Not tested |
| Member role change | Not tested |
| Project milestone create/update | Not tested |
| Project edit and persistence | Not tested |
| Task priority and assignee update | Not tested |
| Task comments | Not tested |
| Activity history after multiple updates | Partially tested |
| Project attachment upload/download | Not tested |
| Task attachment upload/download | Not tested |
| Project archive | Not tested |
| Persistence after refresh and re-login for project/task data | Not fully verified |

## Existing automated evidence to reconcile

The assessment tracker currently records historical test runs including:
- Backend unit suite: 328/328 database-free tests (2026-12-07).
- Analytics service: 42/42 database-free pytest tests (2026-12-07).
- Worker suite: 34/34 database-free mocked/in-memory tests (2026-12-07).
- Isolated PostgreSQL migration verification for migrations 0001–0016 (2026-12-07).

These are repository-tracker records and should be cross-checked against current logs/artifacts before being repeated in a formal submission. They do not prove production analytics, workers, external delivery, or attachment storage are operational.

## Documentation reconciliation warning

The existing `docs/ASSESSMENT_TRACKER.md` contains older statements that production deployment is blocked and that no service was deployed. Those statements conflict with the December 7 production deployment evidence and user-observed live frontend/backend workflows. Reconcile the tracker in a separate reviewed change before submission. Do not silently overwrite historical evidence or promote entire assessment areas to complete based on a small set of smoke tests.
