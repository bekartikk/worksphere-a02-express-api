"""Reusable validation and tenant-boundary helpers for WorkSphere analytics."""

from __future__ import annotations

import math
import re
from datetime import date, datetime, timezone
from typing import Iterable, Protocol

from .errors import (
    AnalyticsValidationError,
    InvalidTimeRangeError,
    TenantBoundaryViolationError,
)

UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)

TASK_STATUSES: tuple[str, ...] = ("todo", "in_progress", "blocked", "done")
TASK_PRIORITIES: tuple[str, ...] = ("low", "normal", "high", "urgent")
PROJECT_STATUSES: tuple[str, ...] = ("active", "archived")
ORGANIZATION_ROLES: tuple[str, ...] = ("owner", "admin", "manager", "member")

MAX_WINDOW_DAYS = 3660


class _TenantScopedRecord(Protocol):
    organization_id: str


def parse_uuid(value: object, *, field_name: str) -> str:
    """Validate and canonicalize a lowercase UUID v1-v8 string."""
    if not isinstance(value, str):
        raise AnalyticsValidationError(f"{field_name} must be a UUID string.")
    normalized = value.strip().lower()
    if not UUID_PATTERN.fullmatch(normalized):
        raise AnalyticsValidationError(f"{field_name} must be a valid UUID.")
    return normalized


def parse_optional_uuid(value: object, *, field_name: str) -> str | None:
    """Validate an optional UUID string, returning None when value is None."""
    if value is None:
        return None
    return parse_uuid(value, field_name=field_name)


def parse_non_empty_text(value: object, *, field_name: str, max_length: int) -> str:
    """Validate trimmed non-empty string within max_length."""
    if not isinstance(value, str):
        raise AnalyticsValidationError(f"{field_name} must be a string.")
    normalized = value.strip()
    if not normalized or len(normalized) > max_length:
        raise AnalyticsValidationError(
            f"{field_name} must be between 1 and {max_length} characters."
        )
    return normalized


def parse_choice(value: object, *, field_name: str, allowed: tuple[str, ...]) -> str:
    """Validate an enum-like string value against allowed choices."""
    if not isinstance(value, str) or value not in allowed:
        raise AnalyticsValidationError(
            f"{field_name} must be one of: {', '.join(allowed)}."
        )
    return value


def parse_utc_datetime(value: object, *, field_name: str) -> datetime:
    """Parse a timezone-aware datetime (or ISO-8601 string) and normalize to UTC."""
    parsed: datetime
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str):
        raw = value.strip()
        if not raw:
            raise AnalyticsValidationError(f"{field_name} must not be empty.")
        if raw.endswith(("Z", "z")):
            raw = raw[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(raw)
        except ValueError as exc:
            raise AnalyticsValidationError(
                f"{field_name} must be a valid ISO-8601 timestamp."
            ) from exc
    else:
        raise AnalyticsValidationError(
            f"{field_name} must be a timezone-aware datetime or ISO-8601 string."
        )

    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise AnalyticsValidationError(f"{field_name} must include a timezone offset.")
    return parsed.astimezone(timezone.utc)


def parse_date(value: object, *, field_name: str) -> date:
    """Parse a pure calendar date (YYYY-MM-DD or datetime.date, rejecting datetime)."""
    if isinstance(value, datetime):
        raise AnalyticsValidationError(f"{field_name} must be a date, not a datetime.")
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        raw = value.strip()
        try:
            return date.fromisoformat(raw)
        except ValueError as exc:
            raise AnalyticsValidationError(
                f"{field_name} must be a valid YYYY-MM-DD date."
            ) from exc
    raise AnalyticsValidationError(f"{field_name} must be a date or YYYY-MM-DD string.")


def parse_non_negative_hours(value: object, *, field_name: str) -> float:
    """Validate a finite non-negative number of hours, rejecting booleans and NaN/Inf."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise AnalyticsValidationError(f"{field_name} must be a finite number.")
    numeric = float(value)
    if not math.isfinite(numeric) or numeric < 0.0:
        raise AnalyticsValidationError(
            f"{field_name} must be finite and greater than or equal to 0."
        )
    return numeric


def parse_optional_non_negative_hours(value: object, *, field_name: str) -> float | None:
    """Validate an optional finite non-negative hour value, preserving None when unavailable."""
    if value is None:
        return None
    return parse_non_negative_hours(value, field_name=field_name)


def assert_single_tenant_scope(
    expected_organization_id: str,
    records: Iterable[_TenantScopedRecord],
    *,
    record_label: str = "record",
) -> None:
    """Ensure every record belongs strictly to expected_organization_id."""
    canonical_org = parse_uuid(expected_organization_id, field_name="organization_id")
    for item in records:
        item_org = parse_uuid(item.organization_id, field_name=f"{record_label}.organization_id")
        if item_org != canonical_org:
            raise TenantBoundaryViolationError(
                f"Cross-tenant {record_label} detected for analytics calculation."
            )


def validate_time_window(start_date: date, end_date: date) -> tuple[date, date]:
    """Validate inclusive date window bounds."""
    if start_date > end_date:
        raise InvalidTimeRangeError("start_date must be on or before end_date.")
    span_days = (end_date - start_date).days
    if span_days > MAX_WINDOW_DAYS:
        raise InvalidTimeRangeError(
            f"Time window cannot exceed {MAX_WINDOW_DAYS} days."
        )
    return start_date, end_date
