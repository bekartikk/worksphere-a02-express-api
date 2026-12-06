"""HTTP integration tests (in-process ASGI via HTTPX) for WorkSphere A06 FastAPI service."""

from __future__ import annotations

import base64
import json
from datetime import date, datetime, timezone

import httpx
import pytest

from worksphere_analytics import ProjectRecord, TaskRecord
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
PROJ_A1 = "33333333-3333-4333-8333-333333333331"
PROJ_B1 = "33333333-3333-4333-8333-333333333339"
USER_A1 = "44444444-4444-4444-8444-444444444441"
USER_B1 = "44444444-4444-4444-8444-444444444449"

TEST_KEY_ID = "test-analytics-key-1"
TEST_SIGNING_KEY = b"0123456789abcdef0123456789abcdef"  # 32 bytes for isolated test only
TEST_SESSION_HASH = "e" * 64
FIXED_NOW = 1_764_800_000


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _sample_repository() -> InMemoryAnalyticsRepository:
    projects = [
        ProjectRecord(
            project_id=PROJ_A1,
            organization_id=ORG_A,
            name="Tenant A Core",
            status="active",
            created_at=datetime(2026, 11, 1, 9, 0, tzinfo=timezone.utc),
        ),
        ProjectRecord(
            project_id=PROJ_B1,
            organization_id=ORG_B,
            name="Tenant B Secret",
            status="active",
            created_at=datetime(2026, 11, 1, 9, 0, tzinfo=timezone.utc),
        ),
    ]
    tasks = [
        TaskRecord(
            task_id="55555555-5555-4555-8555-000000000001",
            organization_id=ORG_A,
            project_id=PROJ_A1,
            title="Tenant A completed task",
            status="done",
            priority="high",
            created_at=datetime(2026, 12, 1, 8, 0, tzinfo=timezone.utc),
            completed_at=datetime(2026, 12, 1, 14, 0, tzinfo=timezone.utc),
            assignee_user_id=USER_A1,
            due_date=date(2026, 12, 5),
            estimated_hours=6.0,
            logged_hours=6.0,
        ),
        TaskRecord(
            task_id="55555555-5555-4555-8555-000000000002",
            organization_id=ORG_A,
            project_id=PROJ_A1,
            title="Tenant A overdue task",
            status="blocked",
            priority="urgent",
            created_at=datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc),
            assignee_user_id=None,
            due_date=date(2026, 12, 1),
            estimated_hours=4.0,
            logged_hours=1.0,
        ),
        TaskRecord(
            task_id="55555555-5555-4555-8555-000000000099",
            organization_id=ORG_B,
            project_id=PROJ_B1,
            title="Tenant B private task",
            status="in_progress",
            priority="urgent",
            created_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
            assignee_user_id=USER_B1,
            estimated_hours=99.0,
            logged_hours=50.0,
        ),
    ]
    return InMemoryAnalyticsRepository(projects=projects, tasks=tasks)


def _auth_settings() -> ServiceAuthSettings:
    return ServiceAuthSettings(
        issuer="worksphere-business-api",
        audience="worksphere-analytics-service",
        signing_keys={TEST_KEY_ID: TEST_SIGNING_KEY},
        clock_skew_seconds=30,
        max_token_ttl_seconds=300,
    )


def _issue_token(
    *,
    organization_id: str = ORG_A,
    actor_user_id: str = USER_A1,
    role: str = "admin",
    session_token_hash: str = TEST_SESSION_HASH,
    issued_at: int = FIXED_NOW,
    ttl_seconds: int = 60,
    issuer: str = "worksphere-business-api",
    audience: str = "worksphere-analytics-service",
    key_id: str = TEST_KEY_ID,
    signing_key: bytes = TEST_SIGNING_KEY,
    nonce: str | None = None,
) -> str:
    return sign_service_context(
        key_id=key_id,
        signing_key=signing_key,
        actor_user_id=actor_user_id,
        organization_id=organization_id,
        role=role,
        session_token_hash=session_token_hash,
        issuer=issuer,
        audience=audience,
        issued_at=issued_at,
        ttl_seconds=ttl_seconds,
        nonce=nonce,
    )


def _client_for(app) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://testserver",
    )


@pytest.mark.anyio
async def test_health_and_readiness_endpoints() -> None:
    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=_sample_repository(),
        now_fn=lambda: float(FIXED_NOW),
    )
    async with _client_for(app) as client:
        health = await client.get("/api/v1/health")
        assert health.status_code == 200
        assert health.json() == {"status": "ok", "service": "worksphere-analytics"}

        ready = await client.get("/api/v1/health/ready")
        assert ready.status_code == 200
        assert ready.json() == {
            "status": "ready",
            "service": "worksphere-analytics",
            "auth_configured": True,
            "replay_store_ready": True,
            "repository_ready": True,
        }


@pytest.mark.anyio
async def test_missing_configuration_fails_closed_503() -> None:
    unconfigured_app = create_app(
        auth_settings=ServiceAuthSettings(signing_keys=None),
        replay_store=None,
        repository=None,
    )
    async with _client_for(unconfigured_app) as client:
        ready = await client.get("/api/v1/health/ready")
        assert ready.status_code == 503
        assert ready.json() == {
            "status": "not_ready",
            "service": "worksphere-analytics",
            "auth_configured": False,
            "replay_store_ready": False,
            "repository_ready": False,
        }

        overview = await client.get("/api/v1/analytics/overview")
        assert overview.status_code == 503
        assert overview.json()["code"] == "SERVICE_AUTH_UNCONFIGURED"

    short_key_app = create_app(
        auth_settings=ServiceAuthSettings(signing_keys={"short": b"too-short"}),
        replay_store=InMemoryNonceReplayStore(),
        repository=_sample_repository(),
    )
    async with _client_for(short_key_app) as client:
        ready = await client.get("/api/v1/health/ready")
        assert ready.status_code == 503
        assert ready.json()["auth_configured"] is False


@pytest.mark.anyio
async def test_valid_signed_requests_across_all_analytics_endpoints() -> None:
    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=_sample_repository(),
        now_fn=lambda: float(FIXED_NOW),
    )
    params = {
        "start_date": "2026-12-01",
        "end_date": "2026-12-02",
        "as_of_date": "2026-12-02",
    }

    async with _client_for(app) as client:
        overview = await client.get(
            "/api/v1/analytics/overview",
            params=params,
            headers={"Authorization": f"Bearer {_issue_token()}"},
        )
        assert overview.status_code == 200
        ov = overview.json()
        assert ov["organization_id"] == ORG_A
        assert ov["total_projects"] == 1
        assert ov["total_tasks"] == 2
        assert ov["completion_rate_pct"] == 50.0
        assert ov["total_estimated_hours"] == 10.0
        assert ov["overdue_metrics"]["overdue_count"] == 1
        assert ov["cycle_time"]["average_hours"] == 6.0
        assert ov["metric_availability"]["cycle_time"] == "available"
        assert ov["metric_availability"]["estimated_hours"] == "available"
        assert TEST_SESSION_HASH not in overview.text

        projects = await client.get(
            "/api/v1/analytics/projects",
            params=params,
            headers={"X-WorkSphere-Service-Context": _issue_token()},
        )
        assert projects.status_code == 200
        pj = projects.json()
        assert pj["organization_id"] == ORG_A
        assert len(pj["projects"]) == 1
        assert pj["projects"][0]["project_id"] == PROJ_A1
        assert pj["metric_availability"]["estimated_hours"] == "available"

        workloads = await client.get(
            "/api/v1/analytics/workloads",
            params=params,
            headers={"Authorization": f"Bearer {_issue_token(role='manager')}"},
        )
        assert workloads.status_code == 200
        wl = workloads.json()
        assert wl["organization_id"] == ORG_A
        assert wl["metric_availability"]["logged_hours"] == "available"
        assert [w["assignee_user_id"] for w in wl["workloads"]] == [USER_A1, None]

        throughput = await client.get(
            "/api/v1/analytics/throughput",
            params=params,
            headers={"Authorization": f"Bearer {_issue_token(role='owner')}"},
        )
        assert throughput.status_code == 200
        tp = throughput.json()
        assert tp["organization_id"] == ORG_A
        assert tp["metric_availability"]["daily_created_throughput"] == "available"
        assert tp["cycle_time"]["completed_sample_count"] == 1
        assert len(tp["daily_throughput"]) == 2
        assert tp["daily_throughput"][0]["created_count"] == 2
        assert tp["daily_throughput"][0]["completed_count"] == 1


@pytest.mark.anyio
async def test_role_permissions_least_privilege_enforced() -> None:
    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=_sample_repository(),
        now_fn=lambda: float(FIXED_NOW),
    )

    async with _client_for(app) as client:
        for allowed_role in ("owner", "admin", "manager"):
            ok = await client.get(
                "/api/v1/analytics/overview",
                headers={"Authorization": f"Bearer {_issue_token(role=allowed_role)}"},
            )
            assert ok.status_code == 200

        denied_member = await client.get(
            "/api/v1/analytics/workloads",
            headers={"Authorization": f"Bearer {_issue_token(role='member')}"},
        )
        assert denied_member.status_code == 403
        assert denied_member.json()["code"] == "ANALYTICS_FORBIDDEN"

        # Unmapped roles ('auditor', 'platform_admin') cannot even be signed cleanly
        # and are rejected fail-closed if manually injected into a signed token payload.
        for unmapped_role in ("auditor", "platform_admin"):
            raw_payload = {
                "v": 1,
                "iss": "worksphere-business-api",
                "aud": "worksphere-analytics-service",
                "key_id": TEST_KEY_ID,
                "actor_user_id": USER_A1,
                "organization_id": ORG_A,
                "role": unmapped_role,
                "session_token_hash": TEST_SESSION_HASH,
                "iat": FIXED_NOW,
                "exp": FIXED_NOW + 60,
                "nonce": "c" * 64,
            }
            import hashlib, hmac as _hmac

            seg = (
                base64.urlsafe_b64encode(
                    json.dumps(raw_payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
                )
                .rstrip(b"=")
                .decode("ascii")
            )
            mac = (
                base64.urlsafe_b64encode(
                    _hmac.new(TEST_SIGNING_KEY, seg.encode("ascii"), hashlib.sha256).digest()
                )
                .rstrip(b"=")
                .decode("ascii")
            )
            resp = await client.get(
                "/api/v1/analytics/overview",
                headers={"Authorization": f"Bearer {seg}.{mac}"},
            )
            assert resp.status_code == 401


@pytest.mark.anyio
async def test_missing_invalid_and_tampered_signatures_return_401() -> None:
    replay_store = InMemoryNonceReplayStore()
    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=replay_store,
        repository=_sample_repository(),
        now_fn=lambda: float(FIXED_NOW),
    )

    fixed_nonce = "a" * 64
    valid_tok = _issue_token(nonce=fixed_nonce)
    payload_seg, mac_seg = valid_tok.split(".")

    # Tamper payload claims without re-signing; must fail signature verification
    # and must NOT consume the nonce before signature verification.
    pad = "=" * (-len(payload_seg) % 4)
    tampered_claims = json.loads(base64.urlsafe_b64decode(payload_seg + pad).decode("utf-8"))
    tampered_claims["organization_id"] = ORG_B
    tampered_seg = (
        base64.urlsafe_b64encode(
            json.dumps(tampered_claims, separators=(",", ":"), sort_keys=True).encode("utf-8")
        )
        .rstrip(b"=")
        .decode("ascii")
    )
    tampered_tok = f"{tampered_seg}.{mac_seg}"
    bad_sig_tok = f"{payload_seg}.{'A' * len(mac_seg)}"
    wrong_key_tok = _issue_token(signing_key=b"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")
    wrong_iss_tok = _issue_token(issuer="untrusted-service")
    wrong_aud_tok = _issue_token(audience="wrong-audience")

    async with _client_for(app) as client:
        for bad_headers in [
            {},
            {"Authorization": "Basic abcdef"},
            {"Authorization": "Bearer "},
            {"Authorization": f"Bearer {tampered_tok}"},
            {"Authorization": f"Bearer {bad_sig_tok}"},
            {"Authorization": f"Bearer {wrong_key_tok}"},
            {"Authorization": f"Bearer {wrong_iss_tok}"},
            {"Authorization": f"Bearer {wrong_aud_tok}"},
            {
                "Authorization": f"Bearer {_issue_token()}",
                "X-WorkSphere-Service-Context": _issue_token(),
            },
        ]:
            resp = await client.get("/api/v1/analytics/overview", headers=bad_headers)
            assert resp.status_code == 401
            assert "WWW-Authenticate" in resp.headers

        # Confirm the forged token attempt above did NOT poison/consume fixed_nonce.
        ok = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {valid_tok}"},
        )
        assert ok.status_code == 200


@pytest.mark.anyio
async def test_expired_and_not_yet_valid_tokens_rejected_401() -> None:
    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=_sample_repository(),
        now_fn=lambda: float(FIXED_NOW),
    )

    expired_tok = _issue_token(issued_at=FIXED_NOW - 120, ttl_seconds=60)
    boundary_expired_tok = _issue_token(issued_at=FIXED_NOW - 60, ttl_seconds=60)
    future_tok = _issue_token(issued_at=FIXED_NOW + 31, ttl_seconds=60)
    excessive_ttl_tok = _issue_token(issued_at=FIXED_NOW, ttl_seconds=301)

    async with _client_for(app) as client:
        for tok in [expired_tok, boundary_expired_tok, future_tok, excessive_ttl_tok]:
            resp = await client.get(
                "/api/v1/analytics/overview",
                headers={"Authorization": f"Bearer {tok}"},
            )
            assert resp.status_code == 401


@pytest.mark.anyio
async def test_replayed_nonce_rejected_401() -> None:
    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=_sample_repository(),
        now_fn=lambda: float(FIXED_NOW),
    )
    tok = _issue_token(nonce="b" * 64)

    async with _client_for(app) as client:
        first = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert first.status_code == 200

        replay = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert replay.status_code == 401
        assert replay.json()["code"] == "REPLAYED_NONCE"


@pytest.mark.anyio
async def test_tenant_mismatch_and_cross_tenant_leakage_rejected_403() -> None:
    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=_sample_repository(),
        now_fn=lambda: float(FIXED_NOW),
    )

    async with _client_for(app) as client:
        # Client attempts to override organization via query param
        q_override = await client.get(
            "/api/v1/analytics/overview",
            params={"organization_id": ORG_B},
            headers={"Authorization": f"Bearer {_issue_token(organization_id=ORG_A)}"},
        )
        assert q_override.status_code == 403
        assert q_override.json()["code"] == "CROSS_TENANT_FORBIDDEN"

        # Client attempts to override organization via header
        h_override = await client.get(
            "/api/v1/analytics/projects",
            headers={
                "Authorization": f"Bearer {_issue_token(organization_id=ORG_A)}",
                "X-Organization-Id": ORG_B,
            },
        )
        assert h_override.status_code == 403
        assert h_override.json()["code"] == "CROSS_TENANT_FORBIDDEN"

        # Invalid client-supplied organization_id rejected with 400
        bad_org = await client.get(
            "/api/v1/analytics/overview",
            params={"organization_id": "not-a-uuid"},
            headers={"Authorization": f"Bearer {_issue_token(organization_id=ORG_A)}"},
        )
        assert bad_org.status_code == 400
        assert bad_org.json()["code"] == "INVALID_ORGANIZATION_ID"

        # Client attempts to substitute or inject session_token_hash via query or header -> 403
        q_session_override = await client.get(
            "/api/v1/analytics/overview",
            params={"session_token_hash": "f" * 64},
            headers={"Authorization": f"Bearer {_issue_token(organization_id=ORG_A)}"},
        )
        assert q_session_override.status_code == 403
        assert q_session_override.json()["code"] == "SESSION_CONTEXT_OVERRIDE_FORBIDDEN"

        h_session_override = await client.get(
            "/api/v1/analytics/overview",
            headers={
                "Authorization": f"Bearer {_issue_token(organization_id=ORG_A)}",
                "X-Session-Token-Hash": "f" * 64,
            },
        )
        assert h_session_override.status_code == 403
        assert h_session_override.json()["code"] == "SESSION_CONTEXT_OVERRIDE_FORBIDDEN"

        # Matching query param is permitted cleanly while still deriving from verified token
        matching = await client.get(
            "/api/v1/analytics/overview",
            params={"organization_id": ORG_A.upper()},
            headers={"Authorization": f"Bearer {_issue_token(organization_id=ORG_A)}"},
        )
        assert matching.status_code == 200
        assert matching.json()["organization_id"] == ORG_A

    # Defense-in-depth: if a buggy repository leaks another tenant's record, A05/A06 fails closed 403.
    class PoisonedCrossTenantRepo:
        def fetch_organization_snapshot(
            self, organization_id: str, *, session_token_hash: str
        ):
            return (
                [
                    ProjectRecord(
                        project_id=PROJ_B1,
                        organization_id=ORG_B,
                        name="Leaked Foreign Tenant Project",
                    )
                ],
                [],
            )

    poisoned_app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=PoisonedCrossTenantRepo(),
        now_fn=lambda: float(FIXED_NOW),
    )
    async with _client_for(poisoned_app) as client:
        leaked = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {_issue_token(organization_id=ORG_A)}"},
        )
        assert leaked.status_code == 403
        assert leaked.json()["code"] == "CROSS_TENANT_FORBIDDEN"


@pytest.mark.anyio
async def test_empty_dataset_and_validation_boundaries() -> None:
    empty_app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=InMemoryAnalyticsRepository(),
        now_fn=lambda: float(FIXED_NOW),
    )
    async with _client_for(empty_app) as client:
        ok = await client.get(
            "/api/v1/analytics/overview",
            params={"start_date": "2026-12-01", "end_date": "2026-12-01"},
            headers={"Authorization": f"Bearer {_issue_token()}"},
        )
        assert ok.status_code == 200
        data = ok.json()
        assert data["total_projects"] == 0
        assert data["total_tasks"] == 0
        assert data["cycle_time"]["average_hours"] is None

        # Only start_date without end_date -> 400
        half_window = await client.get(
            "/api/v1/analytics/throughput",
            params={"start_date": "2026-12-01"},
            headers={"Authorization": f"Bearer {_issue_token()}"},
        )
        assert half_window.status_code == 400

        # Inverted window -> 400
        inverted = await client.get(
            "/api/v1/analytics/throughput",
            params={"start_date": "2026-12-10", "end_date": "2026-12-01"},
            headers={"Authorization": f"Bearer {_issue_token()}"},
        )
        assert inverted.status_code == 400

        # Excessive window > 3660 days -> 400
        too_wide = await client.get(
            "/api/v1/analytics/throughput",
            params={"start_date": "2010-01-01", "end_date": "2026-12-01"},
            headers={"Authorization": f"Bearer {_issue_token()}"},
        )
        assert too_wide.status_code == 400

        # Malformed date query parameter -> 422 sanitized
        bad_date = await client.get(
            "/api/v1/analytics/overview",
            params={"as_of_date": "2026-99-99"},
            headers={"Authorization": f"Bearer {_issue_token()}"},
        )
        assert bad_date.status_code == 422
        assert bad_date.json()["code"] == "INVALID_REQUEST"


@pytest.mark.anyio
async def test_repository_failure_returns_sanitized_503() -> None:
    class FailingRepository:
        def fetch_organization_snapshot(
            self, organization_id: str, *, session_token_hash: str
        ):
            raise RepositoryUnavailableError()

    app = create_app(
        auth_settings=_auth_settings(),
        replay_store=InMemoryNonceReplayStore(),
        repository=FailingRepository(),
        now_fn=lambda: float(FIXED_NOW),
    )
    async with _client_for(app) as client:
        resp = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {_issue_token()}"},
        )
        assert resp.status_code == 503
        assert resp.json() == {
            "code": "ANALYTICS_REPOSITORY_UNAVAILABLE",
            "message": "Analytics data store is unavailable.",
        }
