"""Read-only PostgreSQL analytics repository adapter aligned with migration 0006 and RLS.

NOTES ON SCHEMA & RUNTIME BEHAVIOR:
1. Requires PostgreSQL DB-API 2.0 connections (such as psycopg>=3.1.0, declared in
   pyproject.toml [api]) connected to a provisioned PostgreSQL 0006+ instance.
2. Migration 0004/0006 FORCE ROW LEVEL SECURITY requires BOTH transaction-local
   settings inside each read-only transaction:
   - app.current_session_token_hash (64-hex lowercase SHA-256 digest of live session)
   - app.current_organization_id (verified organization UUID)
   The session digest is received per-request strictly from the HMAC-verified
   ServiceAuthContext minted server-side by the Express gateway, never from client input.
3. Enforces transaction-local ``statement_timeout`` inside ``BEGIN READ ONLY`` so
   long-running analytical queries fail bounded and map cleanly to 503.
4. public.tasks in migration 0006 omits completed_at, estimated_hours, and
   logged_hours columns. This adapter declares SourceCapabilities with those
   capabilities set to False and sets completed_at=None, estimated_hours=None,
   and logged_hours=None rather than fabricating 0.0 values.
"""

from __future__ import annotations

import re
from typing import Any, Callable, Protocol, Sequence

from ..errors import TenantBoundaryViolationError
from ..models import ProjectRecord, SourceCapabilities, TaskRecord
from ..validation import parse_uuid
from .repository import RepositoryUnavailableError

SESSION_HASH_PATTERN = re.compile(r"^[0-9a-f]{64}$")
POSTGRES_0006_CAPABILITIES = SourceCapabilities(
    has_completion_timestamps=False,
    has_estimated_hours=False,
    has_logged_hours=False,
)


class DbCursor(Protocol):
    def execute(self, operation: str, parameters: Sequence[Any] = ()) -> Any: ...
    def fetchone(self) -> Any: ...
    def fetchall(self) -> list[Any]: ...
    def close(self) -> Any: ...


class DbConnection(Protocol):
    def cursor(self) -> DbCursor: ...
    def close(self) -> Any: ...


_PROJECTS_SQL = (
    "SELECT id, organization_id, name, status, created_at, archived_at "
    "FROM public.projects "
    "WHERE organization_id = %s "
    "ORDER BY id"
)

_TASKS_SQL = (
    "SELECT id, organization_id, project_id, milestone_id, assignee_user_id, "
    "title, status, priority, created_at, due_date "
    "FROM public.tasks "
    "WHERE organization_id = %s AND archived_at IS NULL "
    "ORDER BY id"
)


class PostgresAnalyticsRepository:
    """Read-only PostgreSQL AnalyticsRepository preserving FORCE RLS and withTenantContext."""

    def __init__(
        self,
        *,
        connection_factory: Callable[[], DbConnection],
        statement_timeout_ms: int = 5000,
    ) -> None:
        if (
            isinstance(statement_timeout_ms, bool)
            or not isinstance(statement_timeout_ms, int)
            or statement_timeout_ms < 100
            or statement_timeout_ms > 60_000
        ):
            raise ValueError(
                "statement_timeout_ms must be an integer between 100 and 60000."
            )
        self._connection_factory = connection_factory
        self._statement_timeout_ms = statement_timeout_ms

    def source_capabilities(self) -> SourceCapabilities:
        """Declare schema-backed optional fields available in migration 0006."""
        return POSTGRES_0006_CAPABILITIES

    def ping(self) -> bool:
        """Verify PostgreSQL connectivity using a bounded read-only transaction."""
        conn: DbConnection | None = None
        cursor: DbCursor | None = None
        tx_started = False
        try:
            conn = self._connection_factory()
            cursor = conn.cursor()
            cursor.execute("BEGIN READ ONLY")
            tx_started = True
            cursor.execute(
                "SELECT set_config('statement_timeout', %s, true)",
                (f"{self._statement_timeout_ms}ms",),
            )
            cursor.execute("SELECT 1")
            row = cursor.fetchone()
            cursor.execute("COMMIT")
            tx_started = False
            if isinstance(row, (tuple, list)) and row:
                return row[0] == 1
            if isinstance(row, dict):
                return next(iter(row.values()), None) == 1
            return False
        except Exception:
            if tx_started and cursor is not None:
                try:
                    cursor.execute("ROLLBACK")
                except Exception:
                    pass
            return False
        finally:
            if cursor is not None:
                try:
                    cursor.close()
                except Exception:
                    pass
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def fetch_organization_snapshot(
        self,
        organization_id: str,
        *,
        session_token_hash: str,
    ) -> tuple[Sequence[ProjectRecord], Sequence[TaskRecord]]:
        canonical_org = parse_uuid(organization_id, field_name="organization_id")
        if not isinstance(session_token_hash, str) or not SESSION_HASH_PATTERN.fullmatch(
            session_token_hash
        ):
            raise RepositoryUnavailableError(
                "Verified session context is unavailable for tenant database access."
            )

        try:
            conn = self._connection_factory()
        except Exception as exc:
            raise RepositoryUnavailableError() from exc

        cursor: DbCursor | None = None
        tx_started = False
        try:
            cursor = conn.cursor()
            cursor.execute("BEGIN READ ONLY")
            tx_started = True

            cursor.execute(
                "SELECT set_config('app.current_session_token_hash', %s, true)",
                (session_token_hash,),
            )
            cursor.execute(
                "SELECT worksphere_auth.is_current_member(%s) AS is_member",
                (canonical_org,),
            )
            membership_row = cursor.fetchone()
            is_member = (
                bool(membership_row[0])
                if isinstance(membership_row, (tuple, list)) and membership_row
                else bool(membership_row.get("is_member"))
                if isinstance(membership_row, dict)
                else False
            )
            if not is_member:
                raise TenantBoundaryViolationError(
                    "Authenticated session is not a member of the target organization."
                )

            cursor.execute(
                "SELECT set_config('app.current_organization_id', %s, true)",
                (canonical_org,),
            )
            cursor.execute(
                "SELECT set_config('statement_timeout', %s, true)",
                (f"{self._statement_timeout_ms}ms",),
            )

            cursor.execute(_PROJECTS_SQL, (canonical_org,))
            project_rows = cursor.fetchall()

            cursor.execute(_TASKS_SQL, (canonical_org,))
            task_rows = cursor.fetchall()

            cursor.execute("COMMIT")
            tx_started = False
        except TenantBoundaryViolationError:
            if tx_started and cursor is not None:
                try:
                    cursor.execute("ROLLBACK")
                except Exception:
                    pass
            raise
        except Exception as exc:
            if cursor is not None and (tx_started or conn is not None):
                try:
                    cursor.execute("ROLLBACK")
                except Exception:
                    pass
            raise RepositoryUnavailableError() from exc
        finally:
            if cursor is not None:
                try:
                    cursor.close()
                except Exception:
                    pass
            try:
                conn.close()
            except Exception:
                pass

        projects = tuple(self._map_project_row(row) for row in project_rows)
        tasks = tuple(self._map_task_row(row) for row in task_rows)
        return projects, tasks

    @staticmethod
    def _map_project_row(row: Any) -> ProjectRecord:
        if isinstance(row, dict):
            return ProjectRecord(
                project_id=str(row["id"]),
                organization_id=str(row["organization_id"]),
                name=row["name"],
                status=row["status"],
                created_at=row.get("created_at"),
                archived_at=row.get("archived_at"),
            )
        return ProjectRecord(
            project_id=str(row[0]),
            organization_id=str(row[1]),
            name=row[2],
            status=row[3],
            created_at=row[4],
            archived_at=row[5],
        )

    @staticmethod
    def _map_task_row(row: Any) -> TaskRecord:
        # Migration 0006 public.tasks does not define completed_at, estimated_hours,
        # or logged_hours; those fields remain None until a future migration adds them.
        if isinstance(row, dict):
            return TaskRecord(
                task_id=str(row["id"]),
                organization_id=str(row["organization_id"]),
                project_id=str(row["project_id"]),
                milestone_id=str(row["milestone_id"]) if row.get("milestone_id") is not None else None,
                assignee_user_id=str(row["assignee_user_id"]) if row.get("assignee_user_id") is not None else None,
                title=row["title"],
                status=row["status"],
                priority=row["priority"],
                created_at=row["created_at"],
                due_date=row.get("due_date"),
                completed_at=None,
                estimated_hours=None,
                logged_hours=None,
            )
        return TaskRecord(
            task_id=str(row[0]),
            organization_id=str(row[1]),
            project_id=str(row[2]),
            milestone_id=str(row[3]) if row[3] is not None else None,
            assignee_user_id=str(row[4]) if row[4] is not None else None,
            title=row[5],
            status=row[6],
            priority=row[7],
            created_at=row[8],
            due_date=row[9],
            completed_at=None,
            estimated_hours=None,
            logged_hours=None,
        )
