"""Mocked adapter & startup configuration tests for PostgreSQL, Redis, and runtime config."""

from __future__ import annotations

import base64
from datetime import date, datetime, timezone

import httpx
import pytest
from starlette.middleware.cors import CORSMiddleware

from worksphere_analytics import SourceCapabilities, TenantBoundaryViolationError
from worksphere_analytics.api import (
    AnalyticsConfigurationError,
    InMemoryNonceReplayStore,
    PostgresAnalyticsRepository,
    RedisNonceReplayStore,
    RepositoryUnavailableError,
    ServiceAuthSettings,
    ServiceAuthUnavailableError,
    create_app,
    create_configured_app,
    load_runtime_config,
    sign_service_context,
)

ORG_A = "11111111-1111-4111-8111-111111111111"
PROJ_A = "33333333-3333-4333-8333-333333333331"
USER_A = "44444444-4444-4444-8444-444444444441"
TASK_A = "55555555-5555-4555-8555-000000000001"
SESSION_HASH = "a" * 64
TEST_KEY_ID = "key-1"
TEST_KEY_BYTES = b"0123456789abcdef0123456789abcdef"
TEST_KEY_B64URL = base64.urlsafe_b64encode(TEST_KEY_BYTES).rstrip(b"=").decode("ascii")
FIXED_NOW = 1_764_800_000


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


class _FakeRedisClient:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.store: dict[str, tuple[str, int]] = {}
        self.calls: list[tuple[str, str, int, bool]] = []

    def set(self, name: str, value: str, *, ex: int, nx: bool = True):
        if self.fail:
            raise ConnectionError("redis connection refused")
        self.calls.append((name, value, ex, nx))
        if nx and name in self.store:
            return None
        self.store[name] = (value, ex)
        return True


class _FakePgCursor:
    def __init__(self, *, is_member: bool = True, fail_on: str | None = None) -> None:
        self.is_member = is_member
        self.fail_on = fail_on
        self.executed: list[tuple[str, tuple]] = []
        self._last_rows: list[tuple] = []
        self.closed = False

    def execute(self, operation: str, parameters=()) -> None:
        params = tuple(parameters)
        self.executed.append((operation, params))
        if self.fail_on and self.fail_on in operation:
            raise RuntimeError("simulated database query failure")
        if "is_current_member" in operation:
            self._last_rows = [(self.is_member,)]
        elif "FROM public.projects" in operation:
            self._last_rows = [
                (
                    PROJ_A,
                    ORG_A,
                    "Roadmap",
                    "active",
                    datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc),
                    None,
                )
            ]
        elif "FROM public.tasks" in operation:
            self._last_rows = [
                (
                    TASK_A,
                    ORG_A,
                    PROJ_A,
                    None,
                    USER_A,
                    "Ship analytics",
                    "done",
                    "high",
                    datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
                    date(2026, 12, 5),
                )
            ]
        else:
            self._last_rows = []

    def fetchone(self):
        return self._last_rows[0] if self._last_rows else None

    def fetchall(self):
        return list(self._last_rows)

    def close(self) -> None:
        self.closed = True


class _FakePgConnection:
    def __init__(self, cursor: _FakePgCursor) -> None:
        self._cursor = cursor
        self.closed = False

    def cursor(self):
        return self._cursor

    def close(self) -> None:
        self.closed = True


def test_postgres_repository_enforces_rls_context_and_maps_0006_rows() -> None:
    cursor = _FakePgCursor(is_member=True)
    conn = _FakePgConnection(cursor)
    repo = PostgresAnalyticsRepository(connection_factory=lambda: conn)

    projects, tasks = repo.fetch_organization_snapshot(
        ORG_A.upper(),
        session_token_hash=SESSION_HASH,
    )
    assert len(projects) == 1
    assert projects[0].project_id == PROJ_A
    assert projects[0].organization_id == ORG_A
    assert len(tasks) == 1
    assert tasks[0].task_id == TASK_A
    assert tasks[0].completed_at is None
    assert tasks[0].estimated_hours is None
    assert tasks[0].logged_hours is None
    assert repo.source_capabilities() == SourceCapabilities(
        has_completion_timestamps=False,
        has_estimated_hours=False,
        has_logged_hours=False,
    )
    assert cursor.closed and conn.closed

    ops = [op for op, _ in cursor.executed]
    assert ops[0] == "BEGIN READ ONLY"
    assert "app.current_session_token_hash" in ops[1]
    assert cursor.executed[1][1] == (SESSION_HASH,)
    assert "worksphere_auth.is_current_member" in ops[2]
    assert "app.current_organization_id" in ops[3]
    assert "FROM public.projects" in ops[4]
    assert "FROM public.tasks" in ops[5]
    assert ops[6] == "COMMIT"
    assert cursor.executed[4][1] == (ORG_A,)
    assert cursor.executed[5][1] == (ORG_A,)


def test_postgres_repository_rolls_back_and_closes_on_every_failure() -> None:
    non_member_cursor = _FakePgCursor(is_member=False)
    non_member_conn = _FakePgConnection(non_member_cursor)
    repo_non_member = PostgresAnalyticsRepository(connection_factory=lambda: non_member_conn)
    with pytest.raises(TenantBoundaryViolationError):
        repo_non_member.fetch_organization_snapshot(ORG_A, session_token_hash=SESSION_HASH)
    assert non_member_cursor.executed[-1][0] == "ROLLBACK"
    assert non_member_cursor.closed and non_member_conn.closed

    bad_session_repo = PostgresAnalyticsRepository(connection_factory=lambda: non_member_conn)
    with pytest.raises(RepositoryUnavailableError):
        bad_session_repo.fetch_organization_snapshot(ORG_A, session_token_hash="not-a-sha256")

    for fail_point in (
        "BEGIN READ ONLY",
        "app.current_session_token_hash",
        "is_current_member",
        "app.current_organization_id",
        "FROM public.projects",
        "FROM public.tasks",
        "COMMIT",
    ):
        failing_cursor = _FakePgCursor(is_member=True, fail_on=fail_point)
        failing_conn = _FakePgConnection(failing_cursor)
        failing_repo = PostgresAnalyticsRepository(connection_factory=lambda: failing_conn)
        with pytest.raises(RepositoryUnavailableError):
            failing_repo.fetch_organization_snapshot(ORG_A, session_token_hash=SESSION_HASH)
        assert failing_cursor.executed[-1][0] == "ROLLBACK"
        assert failing_cursor.closed and failing_conn.closed

    # Even if ROLLBACK itself raises, error still propagates and cursor/connection still close
    class _RollbackFailingCursor(_FakePgCursor):
        def execute(self, operation: str, parameters=()) -> None:
            if operation == "ROLLBACK":
                self.executed.append((operation, tuple(parameters)))
                raise RuntimeError("simulated rollback failure")
            super().execute(operation, parameters)

    rb_cursor = _RollbackFailingCursor(is_member=True, fail_on="FROM public.projects")
    rb_conn = _FakePgConnection(rb_cursor)
    rb_repo = PostgresAnalyticsRepository(connection_factory=lambda: rb_conn)
    with pytest.raises(RepositoryUnavailableError):
        rb_repo.fetch_organization_snapshot(ORG_A, session_token_hash=SESSION_HASH)
    assert rb_cursor.executed[-1][0] == "ROLLBACK"
    assert rb_cursor.closed and rb_conn.closed


@pytest.mark.anyio
async def test_fastapi_with_postgres_repository_passes_verified_session_hash_and_unavailable_metadata() -> None:
    captured_cursor = _FakePgCursor(is_member=True)
    captured_conn = _FakePgConnection(captured_cursor)
    repo = PostgresAnalyticsRepository(connection_factory=lambda: captured_conn)
    app = create_app(
        auth_settings=ServiceAuthSettings(signing_keys={TEST_KEY_ID: TEST_KEY_BYTES}),
        replay_store=InMemoryNonceReplayStore(),
        repository=repo,
        now_fn=lambda: float(FIXED_NOW),
    )
    tok = sign_service_context(
        key_id=TEST_KEY_ID,
        signing_key=TEST_KEY_BYTES,
        actor_user_id=USER_A,
        organization_id=ORG_A,
        role="admin",
        session_token_hash=SESSION_HASH,
        issued_at=FIXED_NOW,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        resp = await client.get(
            "/api/v1/analytics/overview",
            params={"start_date": "2026-12-01", "end_date": "2026-12-01", "as_of_date": "2026-12-02"},
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["total_estimated_hours"] is None
        assert body["total_logged_hours"] is None
        assert body["cycle_time"]["average_hours"] is None
        assert body["daily_throughput"][0]["completed_count"] is None
        assert body["metric_availability"]["estimated_hours"] == "unavailable"
        assert body["metric_availability"]["logged_hours"] == "unavailable"
        assert body["metric_availability"]["cycle_time"] == "unavailable"
        assert body["metric_availability"]["daily_completed_throughput"] == "unavailable"
        assert body["metric_availability"]["daily_created_throughput"] == "available"
        assert SESSION_HASH not in resp.text
        assert captured_cursor.executed[1] == (
            "SELECT set_config('app.current_session_token_hash', %s, true)",
            (SESSION_HASH,),
        )
        assert captured_cursor.executed[3] == (
            "SELECT set_config('app.current_organization_id', %s, true)",
            (ORG_A,),
        )


@pytest.mark.anyio
async def test_redis_replay_store_consumes_rejects_duplicate_and_fails_closed() -> None:
    redis_client = _FakeRedisClient()
    replay_store = RedisNonceReplayStore(client=redis_client)

    assert replay_store.consume(
        key_id=TEST_KEY_ID,
        nonce="d" * 64,
        expires_at_unix=FIXED_NOW + 60,
        now_unix=FIXED_NOW,
    ) is True
    assert redis_client.calls[-1] == (
        f"worksphere:analytics:nonce:{TEST_KEY_ID}:{'d' * 64}",
        "1",
        60,
        True,
    )

    # Duplicate nonce fails closed
    assert replay_store.consume(
        key_id=TEST_KEY_ID,
        nonce="d" * 64,
        expires_at_unix=FIXED_NOW + 60,
        now_unix=FIXED_NOW,
    ) is False

    # Already expired TTL fails closed without calling Redis
    before_calls = len(redis_client.calls)
    assert replay_store.consume(
        key_id=TEST_KEY_ID,
        nonce="e" * 64,
        expires_at_unix=FIXED_NOW,
        now_unix=FIXED_NOW,
    ) is False
    assert len(redis_client.calls) == before_calls

    # Redis outage fails closed -> 503 via FastAPI
    outage_store = RedisNonceReplayStore(client=_FakeRedisClient(fail=True))
    with pytest.raises(ServiceAuthUnavailableError):
        outage_store.consume(
            key_id=TEST_KEY_ID,
            nonce="f" * 64,
            expires_at_unix=FIXED_NOW + 60,
            now_unix=FIXED_NOW,
        )

    app = create_app(
        auth_settings=ServiceAuthSettings(signing_keys={TEST_KEY_ID: TEST_KEY_BYTES}),
        replay_store=outage_store,
        repository=PostgresAnalyticsRepository(connection_factory=lambda: _FakePgConnection(_FakePgCursor())),
        now_fn=lambda: float(FIXED_NOW),
    )
    tok = sign_service_context(
        key_id=TEST_KEY_ID,
        signing_key=TEST_KEY_BYTES,
        actor_user_id=USER_A,
        organization_id=ORG_A,
        role="owner",
        session_token_hash=SESSION_HASH,
        issued_at=FIXED_NOW,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        resp = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert resp.status_code == 503
        assert resp.json()["code"] == "REPLAY_STORE_UNAVAILABLE"


def test_runtime_config_validates_strictly_and_fails_closed_in_production() -> None:
    with pytest.raises(AnalyticsConfigurationError):
        load_runtime_config({})

    with pytest.raises(AnalyticsConfigurationError):
        load_runtime_config({"WORKSPHERE_ENV": "staging"})

    with pytest.raises(AnalyticsConfigurationError):
        load_runtime_config(
            {
                "WORKSPHERE_ENV": "test",
                "WORKSPHERE_ANALYTICS_HMAC_KEY_ID": "k1",
                "WORKSPHERE_ANALYTICS_HMAC_KEY": "too-short",
            }
        )

    with pytest.raises(AnalyticsConfigurationError):
        load_runtime_config(
            {
                "WORKSPHERE_ENV": "development",
                "WORKSPHERE_ANALYTICS_ALLOW_TEST_INMEMORY": "1",
            }
        )

    with pytest.raises(AnalyticsConfigurationError):
        load_runtime_config(
            {
                "WORKSPHERE_ENV": "production",
                "WORKSPHERE_ANALYTICS_ISSUER": "worksphere-business-api",
                "WORKSPHERE_ANALYTICS_AUDIENCE": "worksphere-analytics-service",
                "WORKSPHERE_ANALYTICS_HMAC_KEY_ID": TEST_KEY_ID,
                "WORKSPHERE_ANALYTICS_HMAC_KEY": TEST_KEY_B64URL,
            }
        )

    prod_cfg = load_runtime_config(
        {
            "WORKSPHERE_ENV": "production",
            "WORKSPHERE_ANALYTICS_ISSUER": "worksphere-business-api",
            "WORKSPHERE_ANALYTICS_AUDIENCE": "worksphere-analytics-service",
            "WORKSPHERE_ANALYTICS_HMAC_KEY_ID": TEST_KEY_ID,
            "WORKSPHERE_ANALYTICS_HMAC_KEY": TEST_KEY_B64URL,
            "WORKSPHERE_ANALYTICS_REDIS_URL": "redis://127.0.0.1:6379/0",
            "WORKSPHERE_ANALYTICS_DATABASE_URL": "postgresql://worksphere_app@127.0.0.1:5432/worksphere",
        }
    )
    assert prod_cfg.signing_keys == {TEST_KEY_ID: TEST_KEY_BYTES}
    # Production refuses startup without real non-inmemory stores injected
    with pytest.raises(AnalyticsConfigurationError):
        create_configured_app(prod_cfg)

    test_cfg = load_runtime_config(
        {
            "WORKSPHERE_ENV": "test",
            "WORKSPHERE_ANALYTICS_HMAC_KEY_ID": TEST_KEY_ID,
            "WORKSPHERE_ANALYTICS_HMAC_KEY": TEST_KEY_B64URL,
            "WORKSPHERE_ANALYTICS_ALLOW_TEST_INMEMORY": "1",
        }
    )
    app = create_configured_app(test_cfg)
    assert not any(mw.cls is CORSMiddleware for mw in app.user_middleware)
