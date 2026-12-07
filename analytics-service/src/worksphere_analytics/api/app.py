"""FastAPI analytics service application factory (WorkSphere A06)."""

import time
from datetime import date
from typing import Annotated, Callable

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from ..aggregations import build_organization_analytics_report
from ..errors import AnalyticsValidationError, TenantBoundaryViolationError
from ..models import OrganizationAnalyticsReport, TimeWindow
from ..validation import parse_uuid
from .auth import (
    ANALYTICS_ALLOWED_ROLES,
    NonceReplayStore,
    ServiceAuthContext,
    ServiceAuthError,
    ServiceAuthSettings,
    ServiceAuthUnavailableError,
    verify_service_context_token,
)
from .repository import AnalyticsRepository, RepositoryUnavailableError
from .schemas import (
    ErrorResponse,
    HealthResponse,
    OrganizationOverviewResponse,
    ProjectsAnalyticsResponse,
    ReadinessResponse,
    ThroughputAnalyticsResponse,
    WorkloadsAnalyticsResponse,
)


def _error_json(status_code: int, code: str, message: str) -> JSONResponse:
    body = ErrorResponse(code=code, message=message).model_dump()
    headers = {"WWW-Authenticate": "Bearer"} if status_code == 401 else None
    return JSONResponse(status_code=status_code, content=body, headers=headers)


def _extract_token(
    authorization: str | None,
    service_context: str | None,
) -> str | None:
    bearer_token: str | None = None
    if authorization is not None:
        parts = authorization.strip().split(" ", 1)
        if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
            raise ServiceAuthError("Malformed Authorization header.")
        bearer_token = parts[1].strip()

    header_token: str | None = None
    if service_context is not None:
        trimmed = service_context.strip()
        if not trimmed:
            raise ServiceAuthError("Malformed service context header.")
        header_token = trimmed

    if bearer_token is not None and header_token is not None:
        if bearer_token != header_token:
            raise ServiceAuthError("Conflicting authentication credentials supplied.")
        return bearer_token
    return header_token if header_token is not None else bearer_token


def _assert_no_tenant_override(
    verified_org_id: str,
    *,
    query_org_id: str | None,
    header_org_id: str | None,
    query_session_token_hash: str | None = None,
    header_session_token_hash: str | None = None,
) -> None:
    """Reject client-supplied organization overrides or session digest substitution attempts."""
    if query_session_token_hash is not None or header_session_token_hash is not None:
        raise ServiceAuthError(
            "Client-supplied session context is forbidden.",
            code="SESSION_CONTEXT_OVERRIDE_FORBIDDEN",
            status_code=403,
        )
    for label, supplied in (
        ("organization_id", query_org_id),
        ("X-Organization-Id", header_org_id),
    ):
        if supplied is None:
            continue
        try:
            canonical_supplied = parse_uuid(supplied, field_name=label)
        except AnalyticsValidationError as exc:
            raise ServiceAuthError(
                "Invalid client organization identifier.",
                code="INVALID_ORGANIZATION_ID",
                status_code=400,
            ) from exc
        if canonical_supplied != verified_org_id:
            raise ServiceAuthError(
                "Cross-tenant organization access is forbidden.",
                code="CROSS_TENANT_FORBIDDEN",
                status_code=403,
            )


def create_app(
    *,
    auth_settings: ServiceAuthSettings | None = None,
    replay_store: NonceReplayStore | None = None,
    repository: AnalyticsRepository | None = None,
    now_fn: Callable[[], float] = time.time,
) -> FastAPI:
    """Build the FastAPI analytics service with explicit fail-closed dependencies."""
    resolved_auth_settings = auth_settings or ServiceAuthSettings()

    app = FastAPI(
        title="WorkSphere Analytics Service",
        version="0.1.0",
        docs_url=None,
        redoc_url=None,
    )

    @app.exception_handler(ServiceAuthUnavailableError)
    async def handle_auth_unavailable(
        _request: Request, exc: ServiceAuthUnavailableError
    ) -> JSONResponse:
        return _error_json(503, exc.code, exc.message)

    @app.exception_handler(ServiceAuthError)
    async def handle_auth_error(
        _request: Request, exc: ServiceAuthError
    ) -> JSONResponse:
        return _error_json(exc.status_code, exc.code, exc.message)

    @app.exception_handler(RepositoryUnavailableError)
    async def handle_repository_unavailable(
        _request: Request, exc: RepositoryUnavailableError
    ) -> JSONResponse:
        return _error_json(503, exc.code, "Analytics data store is unavailable.")

    @app.exception_handler(TenantBoundaryViolationError)
    async def handle_tenant_boundary(
        _request: Request, _exc: TenantBoundaryViolationError
    ) -> JSONResponse:
        return _error_json(
            403, "CROSS_TENANT_FORBIDDEN", "Cross-tenant access is forbidden."
        )

    @app.exception_handler(AnalyticsValidationError)
    async def handle_analytics_validation(
        _request: Request, exc: AnalyticsValidationError
    ) -> JSONResponse:
        return _error_json(400, exc.code, str(exc))

    @app.exception_handler(RequestValidationError)
    async def handle_request_validation(
        _request: Request, _exc: RequestValidationError
    ) -> JSONResponse:
        return _error_json(422, "INVALID_REQUEST", "Request parameters are invalid.")

    @app.exception_handler(Exception)
    async def handle_unexpected_error(
        _request: Request, _exc: Exception
    ) -> JSONResponse:
        return _error_json(
            500, "INTERNAL_ERROR", "An unexpected analytics error occurred."
        )

    def require_service_context(
        authorization: Annotated[str | None, Header(alias="Authorization")] = None,
        service_context: Annotated[
            str | None, Header(alias="X-WorkSphere-Service-Context")
        ] = None,
        header_organization_id: Annotated[
            str | None, Header(alias="X-Organization-Id")
        ] = None,
        header_session_token_hash: Annotated[
            str | None, Header(alias="X-Session-Token-Hash")
        ] = None,
        organization_id: Annotated[str | None, Query()] = None,
        session_token_hash: Annotated[str | None, Query()] = None,
    ) -> ServiceAuthContext:
        # Check configuration readiness before parsing headers so unconfigured
        # instances consistently fail closed with 503 Service Unavailable.
        if not resolved_auth_settings.is_configured() or replay_store is None:
            raise ServiceAuthUnavailableError()
        token = _extract_token(authorization, service_context)
        context = verify_service_context_token(
            token,
            settings=resolved_auth_settings,
            replay_store=replay_store,
            now_fn=now_fn,
        )
        if context.role not in ANALYTICS_ALLOWED_ROLES:
            raise ServiceAuthError(
                "Insufficient role permissions for organization analytics.",
                code="ANALYTICS_FORBIDDEN",
                status_code=403,
            )
        _assert_no_tenant_override(
            context.organization_id,
            query_org_id=organization_id,
            header_org_id=header_organization_id,
            query_session_token_hash=session_token_hash,
            header_session_token_hash=header_session_token_hash,
        )
        return context

    def compute_tenant_report(
        context: ServiceAuthContext,
        start_date: date | None,
        end_date: date | None,
        as_of_date: date | None,
    ) -> OrganizationAnalyticsReport:
        if (start_date is None) != (end_date is None):
            raise AnalyticsValidationError(
                "start_date and end_date must both be provided together."
            )
        if repository is None:
            raise RepositoryUnavailableError()

        window = (
            TimeWindow(start_date=start_date, end_date=end_date)
            if start_date is not None and end_date is not None
            else None
        )
        projects, tasks = repository.fetch_organization_snapshot(
            context.organization_id,
            session_token_hash=context.session_token_hash,
        )
        capabilities_fn = getattr(repository, "source_capabilities", None)
        capabilities = capabilities_fn() if callable(capabilities_fn) else None
        return build_organization_analytics_report(
            organization_id=context.organization_id,
            projects=projects,
            tasks=tasks,
            window=window,
            as_of_date=as_of_date,
            source_capabilities=capabilities,
        )

    @app.get("/api/v1/health", response_model=HealthResponse, tags=["health"])
    def health_check() -> HealthResponse:
        return HealthResponse(status="ok", service="worksphere-analytics")

    @app.get(
        "/api/v1/health/ready",
        response_model=ReadinessResponse,
        responses={503: {"model": ReadinessResponse}},
        tags=["health"],
    )
    def readiness_check() -> ReadinessResponse | JSONResponse:
        auth_ok = resolved_auth_settings.is_configured()
        replay_ping = getattr(replay_store, "ping", None) if replay_store is not None else None
        replay_ok = (
            bool(replay_ping()) if callable(replay_ping) else replay_store is not None
        )
        repo_ping = getattr(repository, "ping", None) if repository is not None else None
        repo_ok = bool(repo_ping()) if callable(repo_ping) else repository is not None
        ready = auth_ok and replay_ok and repo_ok
        payload = ReadinessResponse(
            status="ready" if ready else "not_ready",
            service="worksphere-analytics",
            auth_configured=auth_ok,
            replay_store_ready=replay_ok,
            repository_ready=repo_ok,
        )
        if not ready:
            return JSONResponse(status_code=503, content=payload.model_dump())
        return payload

    @app.get(
        "/api/v1/analytics/overview",
        response_model=OrganizationOverviewResponse,
        tags=["analytics"],
    )
    def get_overview(
        context: Annotated[ServiceAuthContext, Depends(require_service_context)],
        start_date: Annotated[date | None, Query()] = None,
        end_date: Annotated[date | None, Query()] = None,
        as_of_date: Annotated[date | None, Query()] = None,
    ) -> OrganizationOverviewResponse:
        report = compute_tenant_report(context, start_date, end_date, as_of_date)
        return OrganizationOverviewResponse.model_validate(report.to_dict())

    @app.get(
        "/api/v1/analytics/projects",
        response_model=ProjectsAnalyticsResponse,
        tags=["analytics"],
    )
    def get_projects_analytics(
        context: Annotated[ServiceAuthContext, Depends(require_service_context)],
        start_date: Annotated[date | None, Query()] = None,
        end_date: Annotated[date | None, Query()] = None,
        as_of_date: Annotated[date | None, Query()] = None,
    ) -> ProjectsAnalyticsResponse:
        report = compute_tenant_report(context, start_date, end_date, as_of_date)
        data = report.to_dict()
        return ProjectsAnalyticsResponse(
            organization_id=data["organization_id"],
            as_of_date=data["as_of_date"],
            window_start=data["window_start"],
            window_end=data["window_end"],
            total_projects=data["total_projects"],
            active_projects=data["active_projects"],
            metric_availability=data["metric_availability"],
            projects=data["project_summaries"],
        )

    @app.get(
        "/api/v1/analytics/workloads",
        response_model=WorkloadsAnalyticsResponse,
        tags=["analytics"],
    )
    def get_workloads_analytics(
        context: Annotated[ServiceAuthContext, Depends(require_service_context)],
        start_date: Annotated[date | None, Query()] = None,
        end_date: Annotated[date | None, Query()] = None,
        as_of_date: Annotated[date | None, Query()] = None,
    ) -> WorkloadsAnalyticsResponse:
        report = compute_tenant_report(context, start_date, end_date, as_of_date)
        data = report.to_dict()
        return WorkloadsAnalyticsResponse(
            organization_id=data["organization_id"],
            as_of_date=data["as_of_date"],
            window_start=data["window_start"],
            window_end=data["window_end"],
            metric_availability=data["metric_availability"],
            overdue_metrics=data["overdue_metrics"],
            workloads=data["assignee_workloads"],
        )

    @app.get(
        "/api/v1/analytics/throughput",
        response_model=ThroughputAnalyticsResponse,
        tags=["analytics"],
    )
    def get_throughput_analytics(
        context: Annotated[ServiceAuthContext, Depends(require_service_context)],
        start_date: Annotated[date | None, Query()] = None,
        end_date: Annotated[date | None, Query()] = None,
        as_of_date: Annotated[date | None, Query()] = None,
    ) -> ThroughputAnalyticsResponse:
        report = compute_tenant_report(context, start_date, end_date, as_of_date)
        data = report.to_dict()
        return ThroughputAnalyticsResponse(
            organization_id=data["organization_id"],
            as_of_date=data["as_of_date"],
            window_start=data["window_start"],
            window_end=data["window_end"],
            total_tasks=data["total_tasks"],
            completion_rate_pct=data["completion_rate_pct"],
            metric_availability=data["metric_availability"],
            cycle_time=data["cycle_time"],
            daily_throughput=data["daily_throughput"],
        )

    return app
