# WorkSphere Vercel + Render Deployment Checklist

Status: **not deployed or runtime-verified**. This checklist records the safe source-supported topology and the remaining operator gates. It does not authorize production resources, migrations, or purchases.

## Topology

- Vercel hosts the Next.js app from `frontend`. Browser API requests use the existing same-origin `/api/v1/*` rewrite to the HTTPS Render API origin.
- Render hosts one Node web service from `backend`, started with `node src/launch-service.js both`. The business API binds to the platform `PORT` on `0.0.0.0`; the co-located auth child binds to loopback and is reachable only through the business gateway.
- Configure the Render health-check path as `/api/v1/health/ready`. It returns ready only when PostgreSQL and the private auth child are ready. `/api/v1/health` is a basic liveness response, not dependency readiness.
- Keep the backend to one instance while rate limits and realtime fan-out remain process-local. Attachment upload middleware calls the migration 0016 PostgreSQL counter after authentication and fails closed if unavailable; this application-to-PostgreSQL path is not live-verified.

## Vercel project settings

- Framework preset: Next.js.
- Root directory: `frontend`.
- Install command: `npm ci` (using the committed `frontend/package-lock.json`).
- Build command: `npm run build`.
- Output directory: framework default.
- Set `WORKSPHERE_API_ORIGIN` to the exact HTTPS origin shown for the Render web service. Do not use a placeholder to claim a production build succeeded.
- No `NEXT_PUBLIC_*` API-origin setting is needed; the rewrite runs server-side.
- Add the exact Vercel deployment origin to Render's `CORS_ORIGINS` allowlist. Keep preview origins separate and only add those that are intentionally supported.

## Render web service settings

- Runtime: native Node.js service; choose a paid plan sized after measuring the co-located business and auth processes. Do not use the 512 MiB Free instance for this two-process application.
- Root directory: `backend`.
- Build command: `npm ci` (using the committed `backend/package-lock.json`).
- Start command: `node src/launch-service.js both`.
- Node version: set `NODE_VERSION` to the project-tested Node 22.23.5 version. Render's current default may be Node 24 for newly created services; do not rely on the platform default.
- Let Render provide `PORT`; do not expose or map the auth child port.
- Health-check path: `/api/v1/health/ready`.
- Set the service instance count to one until rate limiting and realtime state use a verified shared store.
- Leave `WORKSPHERE_TRUSTED_PROXY_ADDRESSES` unset unless the exact immediate socket peers are independently observed and verified. With it unset, Express trusts no proxy headers and uses the socket peer for coarse IP limits. Do not add CIDRs, broad private ranges, or guessed addresses.
- Enable HTTPS at the Render edge and use the HTTPS Render origin in Vercel. Render terminates public TLS before forwarding to the Node service; database TLS is independently certificate-verified by the application.

## Environment variable names

Configure only values obtained from the actual deployment and secret manager; never place secret values in source or logs.

Render application variables:

- `NODE_ENV`
- `DATABASE_URL` (runtime database role `worksphere_app`)
- `WORKSPHERE_AUTH_DATABASE_URL` (runtime database role `worksphere_authn`)
- `WORKSPHERE_AUTH_TICKET_KEY`
- `WORKSPHERE_AUTH_TICKET_KEY_ID`
- `WORKSPHERE_AUTH_ENVIRONMENT_ID`
- `WORKSPHERE_AUTH_EXPECTED_DATABASE`
- `WORKSPHERE_AUTH_TICKET_AUDIENCE`
- `CORS_ORIGINS`
- `WORKSPHERE_DATABASE_CA_CERT_PATH` (only when the provider requires an application-supplied CA)
- `WORKSPHERE_AUTH_DATABASE_CA_CERT_PATH` (only when the provider requires an application-supplied CA)

Platform-provided or optional names:

- `PORT` (provided by Render)
- `WORKSPHERE_TRUSTED_PROXY_ADDRESSES` (optional; only verified exact IPs)
- `WORKSPHERE_AUTH_REFRESH_TOKENS` (leave unset; refresh-token production operation has not been approved here)

Vercel variable names:

- `WORKSPHERE_API_ORIGIN`

Do not put migration credentials or expected migration identity values in the long-lived application service. The separate operator-controlled migration process uses `MIGRATION_DATABASE_URL`, `MIGRATION_CA_CERT_PATH`, `WORKSPHERE_EXPECTED_REMOTE_DATABASE`, `WORKSPHERE_EXPECTED_REMOTE_MIGRATION_ROLE`, `WORKSPHERE_EXPECTED_REMOTE_SERVER_ADDRESS`, `WORKSPHERE_EXPECTED_REMOTE_SERVER_PORT`, and `WORKSPHERE_EXPECTED_REMOTE_INSTANCE_ID` only when an operator has authorized and verified the destination. The remote runner mode is selected by the reviewed remote entry point; it is not an application-service flag.

## Before first deployment

- Confirm paid-plan budget, region, service account access, domain and Vercel account/project ownership; no resource or billing approval is implied by this file.
- Provision a dedicated PostgreSQL database and separate restricted runtime roles. Obtain the provider's TLS hostname/CA requirements without weakening certificate verification.
- Review the migration 0016 owner/schema bootstrap preconditions and recovery procedure. Back up the target and obtain explicit approval before production migrations. Never run migrations from the application startup command.
- Apply and verify only the migrations required by the released source, including exact checksums and the expected runtime grants, using the separately approved remote migration process.
- Confirm the Render API HTTPS origin from the Render dashboard, then configure the Vercel rewrite origin and exact CORS origin.
- Verify browser login, cookie set/refresh/logout through the Vercel rewrite, readiness outage behavior, the direct socket peer and spoofed forwarding headers, and memory use under both children before sharing the demo URL.
- Verify Render's HTTPS termination and forwarded request behavior at runtime. Do not infer a client IP from a forwarded header unless the exact proxy chain has been verified and configured.

## Disabled or unverified capabilities

- Attachments: disabled in production without private persistent storage and a functioning malware scanner; the scanner fails closed.
- General auth/IP limits remain process-local. Attachment uploads use the PostgreSQL counter function and fail closed when unavailable; the learner reports migration 0016 was validated on isolated PostgreSQL 17.12, but live middleware/function and production-database verification remain pending. No scheduled rate-limit cleanup worker is wired. Keep one instance and disclose restart reset/coarse ingress IP bucketing.
- Analytics, notification delivery, background workers, realtime cross-instance fan-out, and external integrations: do not advertise as operational until their service dependencies and end-to-end behavior are configured and verified.
- Frontend mock E2E and screenshots do not prove live backend authorization or tenant isolation.

## Rollback

- Use Vercel/Render prior successful deployment rollback facilities only after confirming their behavior for this deployment.
- A code rollback does not roll back a forward-only database migration. Keep backups and a migration-specific recovery plan; do not drop data or reverse migrations automatically.
- If migration identity, checksum, owner, ACL, or ledger state is uncertain, stop and obtain operator review before retrying.
