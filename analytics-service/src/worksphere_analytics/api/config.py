"""Typed runtime configuration and safe Uvicorn startup builder for A06."""

from __future__ import annotations

import base64
import binascii
import os
import re
from dataclasses import dataclass
from typing import Mapping

from fastapi import FastAPI

from .app import create_app
from .auth import KEY_ID_PATTERN, InMemoryNonceReplayStore, NonceReplayStore, ServiceAuthSettings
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
    allow_test_inmemory = source.get("WORKSPHERE_ANALYTICS_ALLOW_TEST_INMEMORY", "").strip() == "1"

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
    )


def create_configured_app(
    config: AnalyticsRuntimeConfig,
    *,
    replay_store: NonceReplayStore | None = None,
    repository: AnalyticsRepository | None = None,
) -> FastAPI:
    """Create the FastAPI application without silently falling back to insecure production stores."""
    resolved_replay = replay_store
    resolved_repo = repository

    if config.allow_test_inmemory and config.env == "test":
        if resolved_replay is None:
            resolved_replay = InMemoryNonceReplayStore()
        if resolved_repo is None:
            resolved_repo = InMemoryAnalyticsRepository()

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
