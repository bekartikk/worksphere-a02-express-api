# Background Workers

Planned queue technology: Redis and BullMQ.

Workers will handle asynchronous notifications, workflow actions, scheduled jobs, and integration retries. Jobs must be idempotent, tenant-scoped, retry-safe, and observable.
