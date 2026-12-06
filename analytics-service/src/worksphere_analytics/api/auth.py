"""Service-to-service HMAC-SHA256 authentication and nonce-replay protection for A06."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Mapping, Protocol

from ..validation import ORGANIZATION_ROLES, parse_choice, parse_uuid

KEY_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
NONCE_PATTERN = re.compile(r"^[0-9a-f]{64}$")
SESSION_HASH_PATTERN = re.compile(r"^[0-9a-f]{64}$")
TOKEN_SEGMENT_PATTERN = re.compile(r"^[A-Za-z0-9_-]+$")
ANALYTICS_ALLOWED_ROLES: tuple[str, ...] = ("owner", "admin", "manager")

ALLOWED_CLAIM_KEYS = frozenset(
    {
        "v",
        "iss",
        "aud",
        "key_id",
        "actor_user_id",
        "organization_id",
        "role",
        "session_token_hash",
        "iat",
        "exp",
        "nonce",
    }
)


class ServiceAuthError(Exception):
    """Raised when service-to-service credentials are missing, invalid, expired, or replayed."""

    def __init__(
        self,
        message: str = "Service authentication failed.",
        *,
        code: str = "INVALID_SERVICE_CREDENTIALS",
        status_code: int = 401,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code


class ServiceAuthUnavailableError(Exception):
    """Raised when service-to-service auth configuration or replay store is unavailable."""

    def __init__(
        self,
        message: str = "Analytics authentication service is not configured.",
        *,
        code: str = "SERVICE_AUTH_UNCONFIGURED",
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code


@dataclass(frozen=True, slots=True)
class ServiceAuthContext:
    """Verified server-side caller and tenant context extracted from a signed token."""

    issuer: str
    audience: str
    key_id: str
    actor_user_id: str
    organization_id: str
    role: str
    issued_at: int
    expires_at: int
    nonce: str
    session_token_hash: str = field(repr=False)


class NonceReplayStore(Protocol):
    """Replay-protection contract requiring atomic consume semantics with TTL.

    Production deployments MUST provide a shared, persistent Redis-backed
    implementation using atomic single-use consume semantics (for example,
    ``SET key 1 NX EX ttl`` or an equivalent Lua script) so replay prevention
    survives across worker processes and restarts.
    """

    def consume(
        self,
        *,
        key_id: str,
        nonce: str,
        expires_at_unix: int,
        now_unix: int,
    ) -> bool:
        """Record (key_id, nonce) as used until expires_at_unix.

        Returns True when the nonce is fresh and newly consumed, or False if it
        has already been consumed or is otherwise unacceptable.
        """


class InMemoryNonceReplayStore:
    """Thread-safe in-memory NonceReplayStore for isolated tests ONLY.

    WARNING: Do NOT use InMemoryNonceReplayStore in multi-worker or production
    deployments. Memory is process-local and non-persistent; production requires
    shared Redis-backed atomic consume storage with TTL.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._consumed: dict[tuple[str, str], int] = {}

    def consume(
        self,
        *,
        key_id: str,
        nonce: str,
        expires_at_unix: int,
        now_unix: int,
    ) -> bool:
        if expires_at_unix <= now_unix:
            return False
        cache_key = (key_id, nonce)
        with self._lock:
            expired_keys = [
                k for k, exp_ts in self._consumed.items() if exp_ts <= now_unix
            ]
            for expired in expired_keys:
                del self._consumed[expired]
            if cache_key in self._consumed:
                return False
            self._consumed[cache_key] = expires_at_unix
            return True


@dataclass(frozen=True, slots=True)
class ServiceAuthSettings:
    """Server-side configuration for verifying signed service-context tokens."""

    issuer: str = "worksphere-business-api"
    audience: str = "worksphere-analytics-service"
    signing_keys: Mapping[str, bytes] | None = None
    clock_skew_seconds: int = 30
    max_token_ttl_seconds: int = 300

    def is_configured(self) -> bool:
        if not self.issuer or not self.audience or not self.signing_keys:
            return False
        return all(
            KEY_ID_PATTERN.fullmatch(kid)
            and isinstance(key, (bytes, bytearray))
            and len(key) >= 32
            for kid, key in self.signing_keys.items()
        )


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    if not segment or not TOKEN_SEGMENT_PATTERN.fullmatch(segment):
        raise ServiceAuthError("Malformed service authentication token.")
    padding = "=" * (-len(segment) % 4)
    try:
        decoded = base64.urlsafe_b64decode(segment + padding)
    except Exception as exc:  # pragma: no cover - defensive decode guard
        raise ServiceAuthError("Malformed service authentication token.") from exc
    if _b64url_encode(decoded) != segment:
        raise ServiceAuthError("Malformed service authentication token.")
    return decoded


def sign_service_context(
    *,
    key_id: str,
    signing_key: bytes,
    actor_user_id: str,
    organization_id: str,
    role: str,
    session_token_hash: str,
    issuer: str = "worksphere-business-api",
    audience: str = "worksphere-analytics-service",
    issued_at: int | None = None,
    ttl_seconds: int = 60,
    nonce: str | None = None,
) -> str:
    """Create a signed HMAC-SHA256 service context token (helper for callers/tests)."""
    if not KEY_ID_PATTERN.fullmatch(key_id):
        raise ValueError("key_id must match ^[A-Za-z0-9_-]{1,64}$.")
    if not isinstance(signing_key, (bytes, bytearray)) or len(signing_key) < 32:
        raise ValueError("signing_key must be at least 32 bytes.")
    if ttl_seconds <= 0:
        raise ValueError("ttl_seconds must be positive.")
    if not isinstance(session_token_hash, str) or not SESSION_HASH_PATTERN.fullmatch(
        session_token_hash
    ):
        raise ValueError("session_token_hash must be 64 lowercase hexadecimal characters.")

    now_unix = int(time.time()) if issued_at is None else int(issued_at)
    nonce_hex = secrets.token_hex(32) if nonce is None else nonce
    if not NONCE_PATTERN.fullmatch(nonce_hex):
        raise ValueError("nonce must be 64 lowercase hexadecimal characters.")

    payload = {
        "v": 1,
        "iss": issuer,
        "aud": audience,
        "key_id": key_id,
        "actor_user_id": parse_uuid(actor_user_id, field_name="actor_user_id"),
        "organization_id": parse_uuid(organization_id, field_name="organization_id"),
        "role": parse_choice(role, field_name="role", allowed=ORGANIZATION_ROLES),
        "session_token_hash": session_token_hash,
        "iat": now_unix,
        "exp": now_unix + ttl_seconds,
        "nonce": nonce_hex,
    }
    encoded_payload = _b64url_encode(
        json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )
    mac = hmac.new(
        bytes(signing_key), encoded_payload.encode("ascii"), hashlib.sha256
    ).digest()
    return f"{encoded_payload}.{_b64url_encode(mac)}"


def verify_service_context_token(
    token: str | None,
    *,
    settings: ServiceAuthSettings,
    replay_store: NonceReplayStore | None,
    now_fn: Callable[[], float] = time.time,
) -> ServiceAuthContext:
    """Verify HMAC-SHA256 signature, claims, timestamps, and nonce replay."""
    if not settings.is_configured() or replay_store is None:
        raise ServiceAuthUnavailableError()

    if not isinstance(token, str) or not token.strip():
        raise ServiceAuthError("Missing service authentication token.")

    parts = token.strip().split(".")
    if len(parts) != 2:
        raise ServiceAuthError("Malformed service authentication token.")
    payload_segment, mac_segment = parts

    payload_bytes = _b64url_decode(payload_segment)
    provided_mac = _b64url_decode(mac_segment)
    if len(provided_mac) != 32:
        raise ServiceAuthError("Invalid service authentication signature.")

    try:
        claims = json.loads(payload_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ServiceAuthError("Invalid service authentication payload.") from exc

    if not isinstance(claims, dict) or set(claims.keys()) != ALLOWED_CLAIM_KEYS:
        raise ServiceAuthError("Invalid service authentication claims.")

    key_id = claims.get("key_id")
    if not isinstance(key_id, str) or not KEY_ID_PATTERN.fullmatch(key_id):
        raise ServiceAuthError("Invalid service authentication key identifier.")

    signing_key = (settings.signing_keys or {}).get(key_id)
    if signing_key is None:
        raise ServiceAuthError("Unknown service authentication key.")

    expected_mac = hmac.new(
        bytes(signing_key), payload_segment.encode("ascii"), hashlib.sha256
    ).digest()
    if not hmac.compare_digest(provided_mac, expected_mac):
        raise ServiceAuthError("Invalid service authentication signature.")

    if claims.get("v") != 1 or isinstance(claims.get("v"), bool):
        raise ServiceAuthError("Unsupported service authentication token version.")
    if claims.get("iss") != settings.issuer:
        raise ServiceAuthError("Invalid service authentication issuer.")
    if claims.get("aud") != settings.audience:
        raise ServiceAuthError("Invalid service authentication audience.")

    iat = claims.get("iat")
    exp = claims.get("exp")
    if (
        isinstance(iat, bool)
        or not isinstance(iat, int)
        or isinstance(exp, bool)
        or not isinstance(exp, int)
    ):
        raise ServiceAuthError("Invalid service authentication timestamps.")

    if exp <= iat or (exp - iat) > settings.max_token_ttl_seconds:
        raise ServiceAuthError("Invalid service authentication lifetime.")

    now_unix = int(now_fn())
    if iat > now_unix + settings.clock_skew_seconds:
        raise ServiceAuthError("Service authentication token is not yet valid.")
    if now_unix >= exp:
        raise ServiceAuthError("Service authentication token has expired.")

    nonce = claims.get("nonce")
    if not isinstance(nonce, str) or not NONCE_PATTERN.fullmatch(nonce):
        raise ServiceAuthError("Invalid service authentication nonce.")

    session_token_hash = claims.get("session_token_hash")
    if not isinstance(session_token_hash, str) or not SESSION_HASH_PATTERN.fullmatch(
        session_token_hash
    ):
        raise ServiceAuthError("Invalid service authentication session context.")

    try:
        actor_user_id = parse_uuid(claims.get("actor_user_id"), field_name="actor_user_id")
        organization_id = parse_uuid(
            claims.get("organization_id"), field_name="organization_id"
        )
        role = parse_choice(
            claims.get("role"), field_name="role", allowed=ORGANIZATION_ROLES
        )
    except Exception as exc:
        raise ServiceAuthError("Invalid service authentication identity claims.") from exc

    consumed = replay_store.consume(
        key_id=key_id,
        nonce=nonce,
        expires_at_unix=exp,
        now_unix=now_unix,
    )
    if not consumed:
        raise ServiceAuthError(
            "Service authentication token nonce has already been used.",
            code="REPLAYED_NONCE",
            status_code=401,
        )

    return ServiceAuthContext(
        issuer=settings.issuer,
        audience=settings.audience,
        key_id=key_id,
        actor_user_id=actor_user_id,
        organization_id=organization_id,
        role=role,
        issued_at=iat,
        expires_at=exp,
        nonce=nonce,
        session_token_hash=session_token_hash,
    )
