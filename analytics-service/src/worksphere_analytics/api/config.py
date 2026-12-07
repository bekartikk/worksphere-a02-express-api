"""Typed runtime configuration and safe Uvicorn startup builder for A06."""

from __future__ import annotations

import base64
import binascii
import importlib
import os
import re
from dataclasses import dataclass
from typing import Any, Callable, Mapping

from fastapi import FastAPI

from .app import create_app
from .auth import KEY_ID_PATTERN, InMemoryNonceReplayStore, NonceReplayStore, ServiceAuthSettings
from .postgres_repository import DbConnection, PostgresAnalyticsRepository
from .postgres_tls import verified_psycopg_options
from .redis_replay import RedisAtomicClient, RedisNonceReplayStore
from .repository import AnalyticsRepository, InMemoryAnalyticsRepository

SUPPORTED_ENVS = frozenset({"development", "test", "production"})
HOST_PATTERN = re.compile(r"^[A-Za-z0-9.:-]+$")


class AnalyticsConfigurationError(ValueError):
    """Raised when runtime environment configuration is invalid or incomplete."""


def decode_analytics_signing_key(value: str) -> bytes:
    """Decode a 43-char unpadded base64url 32-byte HMAC key (matches Node signing.js)."""
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ANALYTICS_HMAC_KEY must be a 43-character base64url-encoded 32-byte key."
        )
    try:
        decoded = base64.urlsafe_b64decode(value + "=")
    except (binascii.Error, ValueError) as exc:
        raise AnalyticsConfigurationError("WORKSPHERE_ANALYTICS_HMAC_KEY is invalid.") from exc
    if len(decoded) != 32 or base64.urlsafe_b64encode(decoded).rstrip(b"=").decode("ascii") != value:
        raise AnalyticsConfigurationError("WORKSPHERE_ANALYTICS_HMAC_KEY is invalid.")
    return decoded


@dataclass(frozen=True, slots=True)
class AnalyticsRuntimeConfig:
    """Validated runtime settings for the WorkSphere FastAPI analytics service."""

    env: str
    host: str
    port: int
    issuer: str
    audience: str
    signing_keys: dict[str, bytes] | None
    redis_url: str | None
    database_url: str | None
    allow_test_inmemory: bool
    db_statement_timeout_ms: int = 5000
    database_ca_cert_path: str | None = None


def load_runtime_config(environ: Mapping[str, str] | None = None) -> AnalyticsRuntimeConfig:
    """Load and validate analytics runtime settings strictly from an env mapping."""
    source = os.environ if environ is None else environ

    env_name = source.get("WORKSPHERE_ENV", "").strip()
    if env_name not in SUPPORTED_ENVS:
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ENV must be explicitly set to development, test, or production."
        )

    host = source.get("WORKSPHERE_ANALYTICS_HOST", "127.0.0.1").strip()
    if not host or not HOST_PATTERN.fullmatch(host):
        raise AnalyticsConfigurationError("WORKSPHERE_ANALYTICS_HOST is invalid.")

    raw_port = source.get("WORKSPHERE_ANALYTICS_PORT", "8000").strip()
    if not raw_port.isdigit():
        raise AnalyticsConfigurationError("WORKSPHERE_ANALYTICS_PORT must be an integer TCP port.")
    port = int(raw_port)
    if port < 1 or port > 65535:
        raise AnalyticsConfigurationError("WORKSPHERE_ANALYTICS_PORT must be between 1 and 65535.")

    issuer = source.get(
        "WORKSPHERE_ANALYTICS_ISSUER",
        "" if env_name == "production" else "worksphere-business-api",
    ).strip()
    audience = source.get(
        "WORKSPHERE_ANALYTICS_AUDIENCE",
        "" if env_name == "production" else "worksphere-analytics-service",
    ).strip()
    if not issuer or not audience:
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ANALYTICS_ISSUER and WORKSPHERE_ANALYTICS_AUDIENCE are required."
        )

    key_id = source.get("WORKSPHERE_ANALYTICS_HMAC_KEY_ID", "").strip()
    raw_key = source.get("WORKSPHERE_ANALYTICS_HMAC_KEY", "").strip()
    signing_keys: dict[str, bytes] | None = None
    if key_id or raw_key:
        if not key_id or not KEY_ID_PATTERN.fullmatch(key_id):
            raise AnalyticsConfigurationError(
                "WORKSPHERE_ANALYTICS_HMAC_KEY_ID is required and must match ^[A-Za-z0-9_-]{1,64}$."
            )
        signing_keys = {key_id: decode_analytics_signing_key(raw_key)}

    redis_url = source.get("WORKSPHERE_ANALYTICS_REDIS_URL", "").strip() or None
    database_url = source.get("WORKSPHERE_ANALYTICS_DATABASE_URL", "").strip() or None
    database_ca_cert_path = source.get("WORKSPHERE_ANALYTICS_DATABASE_CA_CERT_PATH", "").strip() or None
    if database_ca_cert_path and not os.path.isabs(database_ca_cert_path):
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ANALYTICS_DATABASE_CA_CERT_PATH must be an absolute path."
        )
    allow_test_inmemory = source.get("WORKSPHERE_ANALYTICS_ALLOW_TEST_INMEMORY", "").strip() == "1"

    raw_stmt_timeout = source.get("WORKSPHERE_ANALYTICS_DB_STATEMENT_TIMEOUT_MS", "5000").strip()
    if not raw_stmt_timeout.isdigit():
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ANALYTICS_DB_STATEMENT_TIMEOUT_MS must be an integer between 100 and 60000."
        )
    db_statement_timeout_ms = int(raw_stmt_timeout)
    if db_statement_timeout_ms < 100 or db_statement_timeout_ms > 60_000:
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ANALYTICS_DB_STATEMENT_TIMEOUT_MS must be between 100 and 60000."
        )

    if allow_test_inmemory and env_name != "test":
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ANALYTICS_ALLOW_TEST_INMEMORY=1 is permitted only when WORKSPHERE_ENV=test."
        )

    if env_name == "production":
        if not signing_keys:
            raise AnalyticsConfigurationError(
                "Production requires WORKSPHERE_ANALYTICS_HMAC_KEY_ID and WORKSPHERE_ANALYTICS_HMAC_KEY."
            )
        if not redis_url:
            raise AnalyticsConfigurationError(
                "Production requires WORKSPHERE_ANALYTICS_REDIS_URL for shared nonce replay protection."
            )
        if not database_url:
            raise AnalyticsConfigurationError(
                "Production requires WORKSPHERE_ANALYTICS_DATABASE_URL for PostgreSQL tenant reads."
            )

    return AnalyticsRuntimeConfig(
        env=env_name,
        host=host,
        port=port,
        issuer=issuer,
        audience=audience,
        signing_keys=signing_keys,
        redis_url=redis_url,
        database_url=database_url,
        allow_test_inmemory=allow_test_inmemory,
        db_statement_timeout_ms=db_statement_timeout_ms,
        database_ca_cert_path=database_ca_cert_path,
    )


def build_redis_replay_store(
    redis_url: str,
    *,
    client_factory: Callable[[str], RedisAtomicClient] | None = None,
) -> RedisNonceReplayStore:
    """Construct a RedisNonceReplayStore from a validated Redis URL or injected factory."""
    if not redis_url.startswith(("redis://", "rediss://")):
        raise AnalyticsConfigurationError(
            "WORKSPHERE_ANALYTICS_REDIS_URL must use redis:// or rediss://."
        )
    if client_factory is not None:
        return RedisNonceReplayStore(client=client_factory(redis_url))
    try:
        redis_module = importlib.import_module("redis")
    except ImportError as exc:
        raise AnalyticsConfigurationError(
            "Production Redis replay protection requires the 'redis' package (>=5.0.0) "
            "or an explicit NonceReplayStore."
        ) from exc
    return RedisNonceReplayStore(
        client=redis_module.Redis.from_url(
            redis_url,
            socket_connect_timeout=2.0,
            socket_timeout=2.0,
        )
    )


def build_postgres_analytics_repository(
    database_url: str,
    *,
    connection_factory: Callable[..., DbConnection] | None = None,
    statement_timeout_ms: int = 5000,
    ca_cert_path: str | None = None,
) -> PostgresAnalyticsRepository:
    """Construct a PostgresAnalyticsRepository from a validated PostgreSQL URL or injected factory."""
    try:
        tls_options = verified_psycopg_options(database_url, ca_cert_path)
    except ValueError as exc:
        raise AnalyticsConfigurationError(str(exc)) from None
    if connection_factory is not None:
        return PostgresAnalyticsRepository(
            connection_factory=lambda: connection_factory(database_url, **tls_options),
            statement_timeout_ms=statement_timeout_ms,
        )
    try:
        psycopg_module = importlib.import_module("psycopg")
    except ImportError as exc:
        raise AnalyticsConfigurationError(
            "Production PostgreSQL analytics reads require the 'psycopg' package (>=3.1.0) "
            "or an explicit AnalyticsRepository."
        ) from exc
    return PostgresAnalyticsRepository(
        connection_factory=lambda: psycopg_module.connect(
            database_url, connect_timeout=5, **tls_options
        ),
        statement_timeout_ms=statement_timeout_ms,
    )


def create_configured_app(
    config: AnalyticsRuntimeConfig,
    *,
    replay_store: NonceReplayStore | None = None,
    repository: AnalyticsRepository | None = None,
    redis_client_factory: Callable[[str], RedisAtomicClient] | None = None,
    db_connection_factory: Callable[[str], DbConnection] | None = None,
) -> FastAPI:
    """Create the FastAPI application without silently falling back to insecure production stores."""
    resolved_replay = replay_store
    resolved_repo = repository

    if config.allow_test_inmemory and config.env == "test":
        if resolved_replay is None:
            resolved_replay = InMemoryNonceReplayStore()
        if resolved_repo is None:
            resolved_repo = InMemoryAnalyticsRepository()

    if resolved_replay is None and config.redis_url:
        resolved_replay = build_redis_replay_store(
            config.redis_url,
            client_factory=redis_client_factory,
        )
    if resolved_repo is None and config.database_url:
        resolved_repo = build_postgres_analytics_repository(
            config.database_url,
            connection_factory=db_connection_factory,
            statement_timeout_ms=config.db_statement_timeout_ms,
            ca_cert_path=config.database_ca_cert_path,
        )

    if config.env == "production":
        if resolved_replay is None:
            raise AnalyticsConfigurationError(
                "Production startup requires an explicit Redis-backed NonceReplayStore instance."
            )
        if resolved_repo is None:
            raise AnalyticsConfigurationError(
                "Production startup requires an explicit PostgreSQL AnalyticsRepository instance."
            )

    return create_app(
        auth_settings=ServiceAuthSettings(
            issuer=config.issuer,
            audience=config.audience,
            signing_keys=config.signing_keys,
        ),
        replay_store=resolved_replay,
        repository=resolved_repo,
    )
