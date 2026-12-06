"""Redis-backed NonceReplayStore adapter using atomic SET NX EX semantics.

NOTE: The 'redis' Python package is not installed in analytics-service/.venv and no
live Redis instance is provisioned yet. Install 'redis>=5.0.0' and supply a live
Redis client (e.g., redis.Redis.from_url(...)) before enabling production replay defense.
"""

from __future__ import annotations

import re
from typing import Protocol

from .auth import KEY_ID_PATTERN, NONCE_PATTERN, ServiceAuthUnavailableError

PREFIX_PATTERN = re.compile(r"^[A-Za-z0-9:_-]{1,64}$")


class RedisAtomicClient(Protocol):
    """Minimal subset of redis.Redis required for atomic TTL nonce consumption."""

    def set(
        self,
        name: str,
        value: str,
        *,
        ex: int,
        nx: bool = True,
    ) -> bool | str | bytes | None:
        """Execute Redis ``SET name value EX ex NX`` atomically."""


class RedisNonceReplayStore:
    """Production-ready NonceReplayStore interface adapter backed by Redis SET NX EX."""

    def __init__(
        self,
        *,
        client: RedisAtomicClient,
        key_prefix: str = "worksphere:analytics:nonce",
    ) -> None:
        if not PREFIX_PATTERN.fullmatch(key_prefix):
            raise ValueError("key_prefix must match ^[A-Za-z0-9:_-]{1,64}$.")
        self._client = client
        self._key_prefix = key_prefix

    def consume(
        self,
        *,
        key_id: str,
        nonce: str,
        expires_at_unix: int,
        now_unix: int,
    ) -> bool:
        if not KEY_ID_PATTERN.fullmatch(key_id) or not NONCE_PATTERN.fullmatch(nonce):
            return False
        ttl_seconds = expires_at_unix - now_unix
        if ttl_seconds <= 0:
            return False

        redis_key = f"{self._key_prefix}:{key_id}:{nonce}"
        try:
            stored = self._client.set(redis_key, "1", ex=ttl_seconds, nx=True)
        except Exception as exc:
            raise ServiceAuthUnavailableError(
                "Replay protection store is unavailable.",
                code="REPLAY_STORE_UNAVAILABLE",
            ) from exc

        if stored is True or stored in ("OK", b"OK"):
            return True
        return False
