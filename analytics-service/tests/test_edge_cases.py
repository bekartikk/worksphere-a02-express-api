"""Edge-case, scale, validation, and permission tests for WorkSphere analytics."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import httpx
import pytest

from worksphere_analytics import (
    AnalyticsValidationError,
    InvalidTimeRangeError,
    ProjectRecord,
    TaskRecord,
    TenantBoundaryViolationError,
    TimeWindow,
    build_organization_analytics_report,
)
from worksphere_analytics.api import (
    InMemoryAnalyticsRepository,
    InMemoryNonceReplayStore,
    RepositoryUnavailableError,
    ServiceAuthSettings,
    create_app,
    sign_service_context,
)

ORG_A = "11111111-1111-4111-8111-111111111111"
ORG_B = "22222222-2222-4222-8222-222222222222"
PROJ_A = "33333333-3333-4333-8333-333333333331"
USER_A = "44444444-4444-4444-8444-444444444441"
TEST_KEY_ID = "edge-test-key-1"
TEST_SIGNING_KEY = b"0123456789abcdef0123456789abcdef"
FIXED_NOW = 1_764_800_000


def test_empty_dataset_produces_zero_metrics_without_division_errors() -> None:
    report = build_organization_analytics_report(
        organization_id=ORG_A,
        projects=[],
        tasks=[],
        as_of_date=date(2026, 12, 5),
    )
    assert report.total_projects == 0
    assert report.active_projects == 0
    assert report.total_tasks == 0
    assert report.completion_rate_pct == 0.0
    assert report.overdue_metrics.overdue_count == 0
    assert report.overdue_metrics.unassigned_open_count == 0


def test_validation_rejects_bad_uuids_naive_datetimes_bad_hours_and_reversed_windows() -> None:
    with pytest.raises(AnalyticsValidationError):
        ProjectRecord(
            project_id="not-a-uuid",
            organization_id=ORG_A,
            name="Bad",
            status="active",
            created_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
        )

    with pytest.raises(AnalyticsValidationError):
        ProjectRecord(
            project_id=PROJ_A,
            organization_id=ORG_A,
            name="Naive",
            status="active",
            created_at=datetime(2026, 12, 1),
        )

    with pytest.raises(AnalyticsValidationError):
        TaskRecord(
            task_id="55555555-5555-4555-8555-000000000001",
            organization_id=ORG_A,
            project_id=PROJ_A,
            title="NaN hours",
            status="todo",
            priority="normal",
            created_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
            estimated_hours=float("nan"),
        )

    with pytest.raises(InvalidTimeRangeError):
        TimeWindow(start_date=date(2026, 12, 10), end_date=date(2026, 12, 1))


def test_cross_tenant_record_raises_tenant_boundary_violation() -> None:
    foreign_project = ProjectRecord(
        project_id=PROJ_A,
        organization_id=ORG_B,
        name="Foreign",
        status="active",
        created_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
    )
    with pytest.raises(TenantBoundaryViolationError):
        build_organization_analytics_report(
            organization_id=ORG_A,
            projects=[foreign_project],
            tasks=[],
            as_of_date=date(2026, 12, 5),
        )


def test_large_dataset_aggregation_correctness() -> None:
    base_dt = datetime(2026, 11, 1, 9, 0, tzinfo=timezone.utc)
    project = ProjectRecord(
        project_id=PROJ_A,
        organization_id=ORG_A,
        name="Scale Project",
        status="active",
        created_at=base_dt,
    )
    tasks: list[TaskRecord] = []
    for i in range(500):
        is_done = i % 2 == 0
        tasks.append(
            TaskRecord(
                task_id=f"55555555-5555-4555-8555-{i:012x}",
                organization_id=ORG_A,
                project_id=PROJ_A,
                title=f"Task {i}",
                status="done" if is_done else "in_progress",
                priority="high" if i % 5 == 0 else "normal",
                created_at=base_dt + timedelta(minutes=i),
                completed_at=(base_dt + timedelta(minutes=i, hours=2)) if is_done else None,
                assignee_user_id=USER_A if i % 4 != 0 else None,
                due_date=date(2026, 12, 1) if not is_done and i % 10 == 1 else date(2026, 12, 20),
                estimated_hours=2.0,
                logged_hours=1.5 if is_done else 0.5,
            )
        )

    report = build_organization_analytics_report(
        organization_id=ORG_A,
        projects=[project],
        tasks=tasks,
        as_of_date=date(2026, 12, 5),
    )
    assert report.total_tasks == 500
    assert report.completion_rate_pct == 50.0
    assert report.total_estimated_hours == 1000.0
    assert report.total_logged_hours == 500.0
    assert report.overdue_metrics.overdue_count == 50


@pytest.mark.anyio
async def test_fastapi_permission_tenant_override_and_unavailable_sanitization() -> None:
    settings = ServiceAuthSettings(
        issuer="worksphere-business-api",
        audience="worksphere-analytics-service",
        signing_keys={TEST_KEY_ID: TEST_SIGNING_KEY},
        clock_skew_seconds=30,
        max_token_ttl_seconds=300,
    )
    repo = InMemoryAnalyticsRepository(projects=[], tasks=[])
    app = create_app(
        auth_settings=settings,
        replay_store=InMemoryNonceReplayStore(),
        repository=repo,
        now_fn=lambda: float(FIXED_NOW),
    )

    member_token = sign_service_context(
        key_id=TEST_KEY_ID,
        signing_key=TEST_SIGNING_KEY,
        issuer="worksphere-business-api",
        audience="worksphere-analytics-service",
        organization_id=ORG_A,
        actor_user_id=USER_A,
        role="member",
        session_token_hash="a" * 64,
        issued_at=FIXED_NOW,
        ttl_seconds=60,
        nonce="1" * 64,
    )
    admin_token = sign_service_context(
        key_id=TEST_KEY_ID,
        signing_key=TEST_SIGNING_KEY,
        issuer="worksphere-business-api",
        audience="worksphere-analytics-service",
        organization_id=ORG_A,
        actor_user_id=USER_A,
        role="admin",
        session_token_hash="b" * 64,
        issued_at=FIXED_NOW,
        ttl_seconds=60,
        nonce="2" * 64,
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        unauth = await client.get("/api/v1/analytics/overview")
        assert unauth.status_code == 401

        forbidden = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {member_token}"},
        )
        assert forbidden.status_code == 403

        cross_tenant = await client.get(
            "/api/v1/analytics/overview",
            headers={
                "Authorization": f"Bearer {admin_token}",
                "X-Organization-Id": ORG_B,
            },
        )
        assert cross_tenant.status_code == 403

    class FailingRepo:
        def fetch_organization_snapshot(self, organization_id: str, *, session_token_hash: str):
            raise RepositoryUnavailableError("sensitive postgres host detail")

    failing_app = create_app(
        auth_settings=settings,
        replay_store=InMemoryNonceReplayStore(),
        repository=FailingRepo(),
        now_fn=lambda: float(FIXED_NOW),
    )
    failing_token = sign_service_context(
        key_id=TEST_KEY_ID,
        signing_key=TEST_SIGNING_KEY,
        issuer="worksphere-business-api",
        audience="worksphere-analytics-service",
        organization_id=ORG_A,
        actor_user_id=USER_A,
        role="owner",
        session_token_hash="c" * 64,
        issued_at=FIXED_NOW,
        ttl_seconds=60,
        nonce="3" * 64,
    )
    failing_transport = httpx.ASGITransport(app=failing_app)
    async with httpx.AsyncClient(transport=failing_transport, base_url="http://testserver") as client:
        res = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {failing_token}"},
        )
        assert res.status_code == 503
        assert "sensitive postgres host detail" not in res.text
