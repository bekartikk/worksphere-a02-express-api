# WorkSphere Submission Package

This folder organizes the project submission, demonstration, evidence, and final review.

## Package contents

- [Submission plan](./SUBMISSION_PLAN.md) — deliverables, order, and readiness gates.
- [Demo video script](./DEMO_VIDEO_SCRIPT.md) — product walkthrough with verified outcomes and honest limitations.
- [Technical presentation script](./TECHNICAL_PRESENTATION_SCRIPT.md) — architecture and engineering explanation.
- [Evidence register](./EVIDENCE_REGISTER.md) — distinguishes owner-reported production checks, automated tests, and unverified functionality.

## Current submission position

WorkSphere has a deployed frontend and backend. The owner reports successful production checks for team creation, invitation creation and acceptance, organization member role change, milestone creation, project editing, task priority/assignee update, task comments, basic task activity history, project archive, and selected persistence behavior.

**13-workflow tally: 11 PASS and 2 FAIL.** Both failures concern project/task attachment uploads, which displayed “Uploads are temporarily unavailable. Please try again later.” Downloads were therefore not verified. Basic activity history passed, but field-level audit detail was not established. Persistence was confirmed for session, organization membership, team, and team role; project/task persistence after re-login was not separately isolated.

Other observed limitations include unavailable analytics reporting, organization settings, and ownership transfer. Invitation email delivery is not enabled; the current flow relies on manually sharing a one-time token. Any token visible in a screenshot should be revoked/expired and must never be included in submission material.

## Final submission priorities

1. Keep the 13-workflow evidence register aligned with the latest manual production checks.
2. Investigate attachment failure through safe, read-only diagnostics first; do not disable malware scanning or private-storage safeguards to make uploads appear to work.
3. Capture fresh, sanitized screenshots and a short product demo reflecting actual current behavior.
4. Prepare the technical explanation, test evidence, known limitations, and assessment mapping.
5. Do not claim a feature is production-verified based only on source code, mocks, or page availability.

## Safety and branch policy

This package is maintained on the submission/worksphere-package branch. Do not merge it into main without review. The production backend auto-deploys from main; documentation-only changes on this branch are intentionally kept separate from deployment. Do not include secrets, invitation tokens, credentials, cookies, or private user data.
