# WorkSphere API Reference & Contracts (A13)

## 1. OpenAPI & Postman Artifacts

- **OpenAPI 3.1 Specification:** [`openapi.json`](openapi.json)
- **Postman Collection:** [`postman/WorkSphere.postman_collection.json`](../../postman/WorkSphere.postman_collection.json)
- **Postman Local Environment Template (Zero Secrets):** [`postman/WorkSphere.local.postman_environment.json`](../../postman/WorkSphere.local.postman_environment.json)
- **FastAPI Analytics OpenAPI:** Served directly by Uvicorn/FastAPI at `/openapi.json` (`worksphere_analytics.api.app`) for internal service-to-service analytics endpoints (`/api/v1/health`, `/api/v1/health/ready`, `/api/v1/analytics/{overview,projects,workloads,throughput}`).

## 2. Security & Multi-Tenant Conventions

1. **Session Cookie + Origin Guard:** Browser calls use the `HttpOnly`, `SameSite=Lax` cookie (`worksphere_session_dev` in development, `__Host-worksphere_session` in test/production). Every `POST`/`PATCH`/`DELETE` route enforces an exact allowlisted `Origin` header (`403 ORIGIN_REJECTED`).
2. **Non-Disclosing Tenant Boundaries:** Accessing another organization (`:organizationId`) as a non-member returns `404 NOT_FOUND` via `withTenantContext`. Attempting to override tenant context via `X-Organization-Id` headers, query params, or mismatched webhook bodies returns `403 CROSS_TENANT_FORBIDDEN`.
3. **Optimistic Concurrency (`409`):** `PATCH /tasks/:taskId` requires `version` and rejects stale writes with `409 TASK_VERSION_CONFLICT`, producing zero outbox/SSE emissions.
4. **Signed Webhook Ingestion:** `/api/v1/integrations/webhooks/:provider/:organizationId` reads raw bytes prior to JSON parsing and enforces HMAC signatures, replay windows (`<= 300s`), and delivery ID deduplication (`409 DUPLICATE_DELIVERY`).

## 3. Attachments (implemented, scanner/storage gated)

The Express API exposes these authenticated, organization-scoped endpoints:

| Method and path | Contract |
| --- | --- |
| `GET /api/v1/organizations/{organizationId}/projects/{projectId}/attachments?limit=50&offset=0` | Returns `{ attachments: Attachment[], nextOffset: number|null }`. `limit` is 1–100 (default 50); `offset` is 0–100000 (default 0). |
| `POST /api/v1/organizations/{organizationId}/projects/{projectId}/attachments` | Raw `application/octet-stream` body (maximum 25 MiB), required `X-Attachment-Filename`, `Idempotency-Key`, session cookie, and exact allowed `Origin`. New upload returns 201; idempotent replay returns 200. Project upload is limited to owner/admin/manager. |
| `GET /api/v1/organizations/{organizationId}/tasks/{taskId}/attachments` | Same paginated envelope; authenticated organization member must have task access. |
| `POST /api/v1/organizations/{organizationId}/tasks/{taskId}/attachments` | Same raw body and headers; managers may upload, members only when assigned to the task. |
| `GET /api/v1/organizations/{organizationId}/attachments/{attachmentId}` | Returns `{ attachment }` metadata. |
| `GET /api/v1/organizations/{organizationId}/attachments/{attachmentId}/content` | Streams only available private content with attachment disposition, `private, no-store` and `nosniff` headers; no storage key/path is returned. |
| `DELETE /api/v1/organizations/{organizationId}/attachments/{attachmentId}` | Soft delete; managers may delete within the organization; a member may delete only their own attachment on a task to which they remain assigned. Returns `{ attachment: { id, state: "deleted" } }`. |

Uploads require raw `application/octet-stream`, filename/idempotency headers and an exact allowed `Origin`; bytes are limited to 25 MiB and type is detected from signatures (PDF, PNG, JPEG, WebP). Errors use `{ error: { code, message } }`; validation/auth/permission/not-found/conflict/size/type/scan/limit failures use corresponding 4xx responses. If scanner, storage or persistent rate-limit dependency is unavailable, upload returns 503 and fails closed. The default app installs an unavailable scanner, so uploads currently return `503 SCANNER_UNAVAILABLE`; production storage also defaults to unavailable unless configured. Source and mocked tests do not prove live upload/download.
