"""Domain errors for the WorkSphere analytics processing package."""


class AnalyticsProcessingError(Exception):
    """Base error for deterministic analytics processing failures."""

    code: str = "ANALYTICS_PROCESSING_ERROR"


class AnalyticsValidationError(AnalyticsProcessingError):
    """Raised when input records, parameters, or numeric values are invalid."""

    code: str = "INVALID_ANALYTICS_INPUT"


class InvalidTimeRangeError(AnalyticsValidationError):
    """Raised when an analytics date window or timestamp range is invalid."""

    code: str = "INVALID_TIME_RANGE"


class TenantBoundaryViolationError(AnalyticsProcessingError):
    """Raised when records cross organization tenant boundaries."""

    code: str = "TENANT_BOUNDARY_VIOLATION"
