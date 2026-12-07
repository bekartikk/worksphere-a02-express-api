# WorkSphere Submission Plan

## 1. Submission goal

Present WorkSphere as a deployed, organization-based SaaS application for project planning, task management, team collaboration, and delivery tracking. Demonstrate only workflows actually observed or independently verified.

## 2. One-hour priority order

| Priority | Action | Current evidence / constraint |
|---|---|---|
| P0 | Protect production and credentials | An invitation token appeared in a screenshot; revoke/expire it and never record or commit it |
| P0 | Handle attachment failures honestly | Project and task upload attempts returned “Uploads are temporarily unavailable. Please try again later.” Downloads are unverified |
| P1 | Preserve accurate evidence | 13 owner-reported workflow checks: 11 PASS, 2 FAIL; see EVIDENCE_REGISTER.md |
| P1 | Capture demo evidence | Record the actual deployed app; narrate only visible, verified outcomes |
| P1 | Finish assessment mapping | Map each of the 15 assessment areas to concrete artifacts, tests, or production observations |
| P2 | Package report and presentation | Export required files and verify they open |

## 3. Recommended deliverables

| Deliverable | Format | Status |
|---|---|---|
| Product demonstration | MP4, 1080p, 16:9 | Script exists; recording required |
| Technical presentation | MP4, 1080p, 16:9 | Script exists; recording required |
| Project report | PDF | Prepare/export |
| README and setup guide | Markdown | Existing docs; final review required |
| API documentation | OpenAPI/Markdown | Existing artifacts; validate |
| Test/evidence appendix | PDF or Markdown | Evidence register prepared; attach logs/screenshots |
| Slide deck | PDF/PPTX | Optional unless required |

Institution/employer instructions take precedence for format, duration, file size, and naming.

## 4. Product demo sequence

1. Introduction and product purpose.
2. Login and workspace.
3. Organization, members, and role change.
4. Team creation and team-level role assignment.
5. Project details, edit, and milestone.
6. Task status, priority, assignee, comment, and basic activity history.
7. Invitation creation/acceptance, explaining manual token sharing and disabled email delivery.
8. Archive behavior; state that restore was not tested.
9. Disclose attachment upload failure and unavailable analytics; do not repeatedly trigger failing production uploads.
10. Close with verified scope and limitations.

Use a dedicated demo account and sanitized browser profile. Hide notifications and unrelated tabs. Never show passwords, tokens, cookies, database URLs, environment variables, or private user data. Do not create extra production data solely for a fuller video.

## 5. Technical presentation sequence

1. Problem and intended users.
2. Current architecture and service boundaries.
3. Frontend, API, authentication, PostgreSQL, analytics, and worker responsibilities.
4. Organization membership, RBAC, and tenant isolation.
5. Data model and migrations.
6. Testing layers: unit, mock-backed, isolated PostgreSQL, and manual production checks.
7. Deployment topology and health/readiness checks.
8. Limitations, risks, and roadmap.

Confirm diagrams, service names, and deployment topology against the current repository and deployment. Do not imply a component is live merely because source or configuration exists.

## 6. Final quality gates

- Every claim is classified as source-inspected, automated-test-verified, user-reported production-tested, or independently production-tested.
- No secrets, tokens, personal information, private customer data, or sensitive logs appear in artifacts.
- Do not bypass malware scanning, private storage, authorization, or safety controls to make a feature appear operational.
- Review README, setup instructions, architecture/API docs, test commands, known limitations, and repository hygiene.
- Export final files, verify they open, check names/sizes, and retain a backup.

## 7. Current known limitations

- Project and task attachment upload attempts returned “Uploads are temporarily unavailable. Please try again later.” Downloads were not verified.
- Analytics reporting was observed unavailable in production.
- Organization settings and ownership transfer were observed unavailable.
- Invitation email delivery is not enabled; acceptance relies on manually sharing a one-time token.
- Project archive passed; restore/unarchive was not tested.
- Basic task activity entries were visible; field-level change detail was not established.
- Session, organization membership, team, and team role persisted through reported refresh/re-login checks; project/task persistence was not separately isolated after re-login.

## 8. Suggested folder layout

    docs/
      submission/
        README.md
        SUBMISSION_PLAN.md
        DEMO_VIDEO_SCRIPT.md
        TECHNICAL_PRESENTATION_SCRIPT.md
        EVIDENCE_REGISTER.md
      architecture/
      deployment/
      assessment-01/

Prefer existing project documentation over duplication.
