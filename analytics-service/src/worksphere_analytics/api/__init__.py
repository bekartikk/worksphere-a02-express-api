"""FastAPI analytics service package (WorkSphere A06)."""

from .app import create_app
from .auth import (
    ANALYTICS_ALLOWED_ROLES,
    InMemoryNonceReplayStore,
    NonceReplayStore,
    ServiceAuthContext,
    ServiceAuthError,
    ServiceAuthSettings,
    ServiceAuthUnavailableError,
    sign_service_context,
    verify_service_context_token,
)
from .config import (
    AnalyticsConfigurationError,
    AnalyticsRuntimeConfig,
    create_configured_app,
    decode_analytics_signing_key,
    load_runtime_config,
)
from .postgres_repository import PostgresAnalyticsRepository
from .redis_replay import RedisAtomicClient, RedisNonceReplayStore
from .repository import (
    AnalyticsRepository,
    InMemoryAnalyticsRepository,
    RepositoryUnavailableError,
)
from .schemas import (
    ErrorResponse,
    HealthResponse,
    MetricAvailabilitySchema,
    OrganizationOverviewResponse,
    ProjectsAnalyticsResponse,
    ReadinessResponse,
    ThroughputAnalyticsResponse,
    WorkloadsAnalyticsResponse,
)

__all__ = [
    "ANALYTICS_ALLOWED_ROLES",
    "AnalyticsConfigurationError",
    "AnalyticsRepository",
    "AnalyticsRuntimeConfig",
    "ErrorResponse",
    "HealthResponse",
    "InMemoryAnalyticsRepository",
    "InMemoryNonceReplayStore",
    "MetricAvailabilitySchema",
    "NonceReplayStore",
    "OrganizationOverviewResponse",
    "PostgresAnalyticsRepository",
    "ProjectsAnalyticsResponse",
    "ReadinessResponse",
    "RedisAtomicClient",
    "RedisNonceReplayStore",
    "RepositoryUnavailableError",
    "ServiceAuthContext",
    "ServiceAuthError",
    "ServiceAuthSettings",
    "ServiceAuthUnavailableError",
    "ThroughputAnalyticsResponse",
    "WorkloadsAnalyticsResponse",
    "create_app",
    "create_configured_app",
    "decode_analytics_signing_key",
    "load_runtime_config",
    "sign_service_context",
    "verify_service_context_token",
]
