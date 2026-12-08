# WorkSphere Technical Presentation — Script

**Target duration:** 3–4 minutes  
**Audience:** Technical evaluator, project reviewer, or interview panel

## 1. Problem and objective (0:00–0:30)

“WorkSphere addresses the challenge of coordinating projects, tasks, team members, and delivery progress across an organization. The goal is to provide a centralized workspace with role-aware access and a foundation for workflow automation and reporting.”

## 2. Architecture (0:30–1:20)

“WorkSphere uses a web frontend and an API backend, with PostgreSQL as its relational data store. The repository also contains analytics and worker components. The frontend communicates with backend APIs, while backend services enforce authentication, organization membership, and access rules.”

Verify current architecture diagrams, service names, and deployment topology before recording. Do not imply every repository component is deployed or connected in production.

## 3. Security and multi-tenancy (1:20–2:00)

“The application is designed around organization-scoped access. Membership roles support authorization decisions, and tenant isolation is an important security boundary. Authentication and selected cross-user access checks have been manually exercised in production. Broader role-by-role and endpoint-by-endpoint authorization coverage remains part of the verification work.”

Do not disclose signing-key details, connection strings, tokens, private IPs, or sensitive infrastructure settings.

## 4. Testing and engineering (2:00–2:45)

“Testing spans unit tests, mock-backed frontend tests, isolated database integration tests, and manual production checks. These provide different kinds of evidence. A mock-backed test does not prove a live integration, and a passing source-level test does not prove that a deployed workflow is operational.”

Use only fresh, reproducible test totals and retain the command output.

## 5. Deployment and operational diagnosis (2:45–3:25)

“The application has a deployed frontend and a Render-hosted backend. During the production walkthrough, the backend readiness endpoint reported ready, with PostgreSQL and authentication healthy.

A read-only review of Render application logs also identified why attachment uploads are currently unavailable: the attachment rate limiter logged the safe error code RATE_LIMIT_UNAVAILABLE twice. Source inspection shows that this gate depends on a shared database rate-limit query and intentionally fails closed if the dependency is unavailable, times out, or returns an invalid result. The logs do not expose the underlying database exception, so the precise cause remains under investigation. The security gate has not been bypassed.”

Show only public health information and sanitized log excerpts. Never show environment-variable screens or secrets.

## 6. Limitations and roadmap (3:25–4:00)

“Current limitations include unavailable analytics reporting, organization settings, and ownership transfer. Invitation delivery currently requires manual token sharing. Project and task attachment uploads failed because the shared rate-limit dependency was unavailable; successful downloads were not verified. The next step is a read-only check of the database function and permissions used by the rate limiter, followed by a reviewed, tested fix if needed.”

## 7. Close

“WorkSphere demonstrates a deployed foundation for organization-based project and task collaboration. This presentation distinguishes implemented code, automated test evidence, and owner-reported production behavior.”

## Presenter preparation

- Confirm architecture statements against current source and live services.
- Update test counts from fresh, reproducible runs.
- Do not claim a service is production-integrated merely because its folder or deployment configuration exists.
- Use sanitized diagrams and screenshots.
- Be prepared to explain one design decision, one security control, one testing limitation, and the attachment rate-limit diagnosis.
