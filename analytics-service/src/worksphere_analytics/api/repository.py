"""Repository protocol and isolated in-memory test repository for A06."""

from __future__ import annotations

import re
from typing import Iterable, Protocol, Sequence

from ..models import ProjectRecord, SourceCapabilities, TaskRecord
from ..validation import parse_uuid

SESSION_HASH_PATTERN = re.compile(r"^[0-9a-f]{64}$")


class RepositoryUnavailableError(Exception):
    """Raised when the analytics backing store cannot serve tenant snapshots."""

    def __init__(
        self,
        message: str = "Analytics data store is unavailable.",
        *,
        code: str = "ANALYTICS_REPOSITORY_UNAVAILABLE",
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class AnalyticsRepository(Protocol):
    """Tenant-scoped read contract for loading organization projects and tasks.

    NOTE: Production integrations must enforce tenant isolation at the database
    query / PostgreSQL RLS layer as well as inside worksphere_analytics.
    """

    def fetch_organization_snapshot(
        self,
        organization_id: str,
        *,
        session_token_hash: str,
    ) -> tuple[Sequence[ProjectRecord], Sequence[TaskRecord]]:
        """Load projects and tasks strictly for the verified organization_id and session."""


class InMemoryAnalyticsRepository:
    """Isolated in-memory repository for unit and HTTP tests ONLY.

    This test double does not connect to PostgreSQL and is not a production store.
    """

    def __init__(
        self,
        *,
        projects: Iterable[ProjectRecord] = (),
        tasks: Iterable[TaskRecord] = (),
        source_capabilities: SourceCapabilities | None = None,
    ) -> None:
        self._projects: list[ProjectRecord] = list(projects)
        self._tasks: list[TaskRecord] = list(tasks)
        self._source_capabilities = source_capabilities

    def source_capabilities(self) -> SourceCapabilities | None:
        return self._source_capabilities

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
        scoped_projects = tuple(
            p for p in self._projects if p.organization_id == canonical_org
        )
        scoped_tasks = tuple(
            t for t in self._tasks if t.organization_id == canonical_org
        )
        return scoped_projects, scoped_tasks
