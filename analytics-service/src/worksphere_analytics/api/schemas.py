"""Strict Pydantic v2 request and response schemas for FastAPI endpoints."""

from __future__ import annotations

from datetime import date
from typing import Literal

from pydantic import BaseModel, ConfigDict


class ErrorResponse(BaseModel):
    """Sanitized API error response envelope."""

    model_config = ConfigDict(extra="forbid")

    code: str
    message: str


class HealthResponse(BaseModel):
    """Liveness response."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ok"]
    service: Literal["worksphere-analytics"]


class ReadinessResponse(BaseModel):
    """Readiness response reporting configuration and replay/repository availability."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ready", "not_ready"]
    service: Literal["worksphere-analytics"]
    auth_configured: bool
    replay_store_ready: bool
    repository_ready: bool


class CountShareSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: str
    count: int
    percentage: float


class OverdueMetricsSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    overdue_count: int
    due_within_7_days_count: int
    unassigned_open_count: int


class CycleTimeMetricsSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    completed_sample_count: int
    average_hours: float | None
    median_hours: float | None
    p90_hours: float | None


AvailabilityStateLiteral = Literal["available", "partial", "unavailable"]


class MetricAvailabilitySchema(BaseModel):
    """Explicit data-quality availability metadata for every analytics metric group."""

    model_config = ConfigDict(extra="forbid")

    status_and_priority: AvailabilityStateLiteral
    overdue_and_unassigned: AvailabilityStateLiteral
    project_and_assignee_counts: AvailabilityStateLiteral
    daily_created_throughput: AvailabilityStateLiteral
    daily_completed_throughput: AvailabilityStateLiteral
    cycle_time: AvailabilityStateLiteral
    estimated_hours: AvailabilityStateLiteral
    logged_hours: AvailabilityStateLiteral


class ProjectSummarySchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: str
    name: str
    status: Literal["active", "archived"]
    total_tasks: int
    done_tasks: int
    blocked_tasks: int
    overdue_tasks: int
    completion_rate_pct: float
    estimated_hours: float | None
    logged_hours: float | None


class AssigneeWorkloadSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    assignee_user_id: str | None
    total_tasks: int
    open_tasks: int
    blocked_tasks: int
    done_tasks: int
    overdue_tasks: int
    estimated_hours: float | None
    logged_hours: float | None


class DailyThroughputPointSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    day: date
    created_count: int
    completed_count: int | None


class OrganizationOverviewResponse(BaseModel):
    """Complete organization analytics overview payload."""

    model_config = ConfigDict(extra="forbid")

    organization_id: str
    as_of_date: date
    window_start: date | None
    window_end: date | None
    total_projects: int
    active_projects: int
    total_tasks: int
    completion_rate_pct: float
    total_estimated_hours: float | None
    total_logged_hours: float | None
    metric_availability: MetricAvailabilitySchema
    status_distribution: list[CountShareSchema]
    priority_distribution: list[CountShareSchema]
    overdue_metrics: OverdueMetricsSchema
    cycle_time: CycleTimeMetricsSchema
    project_summaries: list[ProjectSummarySchema]
    assignee_workloads: list[AssigneeWorkloadSchema]
    daily_throughput: list[DailyThroughputPointSchema]


class ProjectsAnalyticsResponse(BaseModel):
    """Per-project analytics breakdown scoped to the verified organization."""

    model_config = ConfigDict(extra="forbid")

    organization_id: str
    as_of_date: date
    window_start: date | None
    window_end: date | None
    total_projects: int
    active_projects: int
    metric_availability: MetricAvailabilitySchema
    projects: list[ProjectSummarySchema]


class WorkloadsAnalyticsResponse(BaseModel):
    """Assignee workload and overdue risk breakdown scoped to the verified organization."""

    model_config = ConfigDict(extra="forbid")

    organization_id: str
    as_of_date: date
    window_start: date | None
    window_end: date | None
    metric_availability: MetricAvailabilitySchema
    overdue_metrics: OverdueMetricsSchema
    workloads: list[AssigneeWorkloadSchema]


class ThroughputAnalyticsResponse(BaseModel):
    """Cycle-time and daily throughput analytics scoped to the verified organization."""

    model_config = ConfigDict(extra="forbid")

    organization_id: str
    as_of_date: date
    window_start: date | None
    window_end: date | None
    total_tasks: int
    completion_rate_pct: float
    metric_availability: MetricAvailabilitySchema
    cycle_time: CycleTimeMetricsSchema
    daily_throughput: list[DailyThroughputPointSchema]
