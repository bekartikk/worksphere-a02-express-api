"""Typed immutable domain and analytics output models."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Literal

from .errors import AnalyticsValidationError, InvalidTimeRangeError
from .validation import (
    PROJECT_STATUSES,
    TASK_PRIORITIES,
    TASK_STATUSES,
    parse_choice,
    parse_date,
    parse_non_empty_text,
    parse_optional_non_negative_hours,
    parse_optional_uuid,
    parse_utc_datetime,
    parse_uuid,
    validate_time_window,
)

AvailabilityState = Literal["available", "partial", "unavailable"]


@dataclass(frozen=True, slots=True)
class TimeWindow:
    """Inclusive UTC date window for analytics filtering and throughput reporting."""

    start_date: date
    end_date: date

    def __post_init__(self) -> None:
        parsed_start = parse_date(self.start_date, field_name="start_date")
        parsed_end = parse_date(self.end_date, field_name="end_date")
        validate_time_window(parsed_start, parsed_end)
        object.__setattr__(self, "start_date", parsed_start)
        object.__setattr__(self, "end_date", parsed_end)


@dataclass(frozen=True, slots=True)
class ProjectRecord:
    """Normalized WorkSphere project input record matching migration 0006 fields."""

    project_id: str
    organization_id: str
    name: str
    status: str = "active"
    created_at: datetime | None = None
    archived_at: datetime | None = None

    def __post_init__(self) -> None:
        object.__setattr__(
            self, "project_id", parse_uuid(self.project_id, field_name="project_id")
        )
        object.__setattr__(
            self,
            "organization_id",
            parse_uuid(self.organization_id, field_name="organization_id"),
        )
        object.__setattr__(
            self, "name", parse_non_empty_text(self.name, field_name="name", max_length=160)
        )
        normalized_status = parse_choice(
            self.status, field_name="status", allowed=PROJECT_STATUSES
        )
        object.__setattr__(self, "status", normalized_status)

        created = (
            parse_utc_datetime(self.created_at, field_name="created_at")
            if self.created_at is not None
            else None
        )
        archived = (
            parse_utc_datetime(self.archived_at, field_name="archived_at")
            if self.archived_at is not None
            else None
        )
        if normalized_status == "archived" and archived is None and created is not None:
            raise AnalyticsValidationError(
                "archived projects with created_at must specify archived_at."
            )
        if normalized_status == "active" and archived is not None:
            raise AnalyticsValidationError("active projects must not set archived_at.")
        if created is not None and archived is not None and archived < created:
            raise InvalidTimeRangeError("archived_at cannot precede created_at.")

        object.__setattr__(self, "created_at", created)
        object.__setattr__(self, "archived_at", archived)


@dataclass(frozen=True, slots=True)
class TaskRecord:
    """Normalized WorkSphere task input record matching migration 0006 fields."""

    task_id: str
    organization_id: str
    project_id: str
    title: str
    status: str
    priority: str
    created_at: datetime
    milestone_id: str | None = None
    assignee_user_id: str | None = None
    due_date: date | None = None
    completed_at: datetime | None = None
    estimated_hours: float | None = None
    logged_hours: float | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "task_id", parse_uuid(self.task_id, field_name="task_id"))
        object.__setattr__(
            self,
            "organization_id",
            parse_uuid(self.organization_id, field_name="organization_id"),
        )
        object.__setattr__(
            self, "project_id", parse_uuid(self.project_id, field_name="project_id")
        )
        object.__setattr__(
            self,
            "title",
            parse_non_empty_text(self.title, field_name="title", max_length=240),
        )
        normalized_status = parse_choice(
            self.status, field_name="status", allowed=TASK_STATUSES
        )
        object.__setattr__(self, "status", normalized_status)
        object.__setattr__(
            self,
            "priority",
            parse_choice(self.priority, field_name="priority", allowed=TASK_PRIORITIES),
        )
        normalized_created = parse_utc_datetime(self.created_at, field_name="created_at")
        object.__setattr__(self, "created_at", normalized_created)
        object.__setattr__(
            self,
            "milestone_id",
            parse_optional_uuid(self.milestone_id, field_name="milestone_id"),
        )
        object.__setattr__(
            self,
            "assignee_user_id",
            parse_optional_uuid(self.assignee_user_id, field_name="assignee_user_id"),
        )
        normalized_due = (
            parse_date(self.due_date, field_name="due_date")
            if self.due_date is not None
            else None
        )
        object.__setattr__(self, "due_date", normalized_due)

        normalized_completed = (
            parse_utc_datetime(self.completed_at, field_name="completed_at")
            if self.completed_at is not None
            else None
        )
        if normalized_completed is not None:
            if normalized_status != "done":
                raise AnalyticsValidationError(
                    "completed_at may only be set when task status is 'done'."
                )
            if normalized_completed < normalized_created:
                raise InvalidTimeRangeError("completed_at cannot precede created_at.")
        object.__setattr__(self, "completed_at", normalized_completed)

        object.__setattr__(
            self,
            "estimated_hours",
            parse_optional_non_negative_hours(
                self.estimated_hours, field_name="estimated_hours"
            ),
        )
        object.__setattr__(
            self,
            "logged_hours",
            parse_optional_non_negative_hours(
                self.logged_hours, field_name="logged_hours"
            ),
        )


@dataclass(frozen=True, slots=True)
class CountShare:
    """Count and percentage share for a single status or priority bucket."""

    key: str
    count: int
    percentage: float

    def to_dict(self) -> dict[str, Any]:
        return {"key": self.key, "count": self.count, "percentage": self.percentage}


@dataclass(frozen=True, slots=True)
class OverdueMetrics:
    """Due-date and assignment risk summary for non-completed tasks."""

    overdue_count: int
    due_within_7_days_count: int
    unassigned_open_count: int

    def to_dict(self) -> dict[str, int]:
        return {
            "overdue_count": self.overdue_count,
            "due_within_7_days_count": self.due_within_7_days_count,
            "unassigned_open_count": self.unassigned_open_count,
        }


@dataclass(frozen=True, slots=True)
class CycleTimeMetrics:
    """Task cycle-time statistics in hours across completed tasks with timestamps."""

    completed_sample_count: int
    average_hours: float | None
    median_hours: float | None
    p90_hours: float | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "completed_sample_count": self.completed_sample_count,
            "average_hours": self.average_hours,
            "median_hours": self.median_hours,
            "p90_hours": self.p90_hours,
        }


@dataclass(frozen=True, slots=True)
class SourceCapabilities:
    """Declares which optional task fields are supported by the backing repository."""

    has_completion_timestamps: bool | None = None
    has_estimated_hours: bool | None = None
    has_logged_hours: bool | None = None


@dataclass(frozen=True, slots=True)
class MetricAvailability:
    """Explicit data-quality availability metadata for every analytics metric group."""

    status_and_priority: AvailabilityState
    overdue_and_unassigned: AvailabilityState
    project_and_assignee_counts: AvailabilityState
    daily_created_throughput: AvailabilityState
    daily_completed_throughput: AvailabilityState
    cycle_time: AvailabilityState
    estimated_hours: AvailabilityState
    logged_hours: AvailabilityState

    def to_dict(self) -> dict[str, str]:
        return {
            "status_and_priority": self.status_and_priority,
            "overdue_and_unassigned": self.overdue_and_unassigned,
            "project_and_assignee_counts": self.project_and_assignee_counts,
            "daily_created_throughput": self.daily_created_throughput,
            "daily_completed_throughput": self.daily_completed_throughput,
            "cycle_time": self.cycle_time,
            "estimated_hours": self.estimated_hours,
            "logged_hours": self.logged_hours,
        }


@dataclass(frozen=True, slots=True)
class AssigneeWorkload:
    """Per-assignee task load and logged hours within an organization."""

    assignee_user_id: str | None
    total_tasks: int
    open_tasks: int
    blocked_tasks: int
    done_tasks: int
    overdue_tasks: int
    estimated_hours: float | None
    logged_hours: float | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "assignee_user_id": self.assignee_user_id,
            "total_tasks": self.total_tasks,
            "open_tasks": self.open_tasks,
            "blocked_tasks": self.blocked_tasks,
            "done_tasks": self.done_tasks,
            "overdue_tasks": self.overdue_tasks,
            "estimated_hours": self.estimated_hours,
            "logged_hours": self.logged_hours,
        }


@dataclass(frozen=True, slots=True)
class ProjectSummary:
    """Per-project task completion, risk, and effort breakdown."""

    project_id: str
    name: str
    status: str
    total_tasks: int
    done_tasks: int
    blocked_tasks: int
    overdue_tasks: int
    completion_rate_pct: float
    estimated_hours: float | None
    logged_hours: float | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "project_id": self.project_id,
            "name": self.name,
            "status": self.status,
            "total_tasks": self.total_tasks,
            "done_tasks": self.done_tasks,
            "blocked_tasks": self.blocked_tasks,
            "overdue_tasks": self.overdue_tasks,
            "completion_rate_pct": self.completion_rate_pct,
            "estimated_hours": self.estimated_hours,
            "logged_hours": self.logged_hours,
        }


@dataclass(frozen=True, slots=True)
class DailyThroughputPoint:
    """Daily created vs completed task counts for a single calendar day."""

    day: date
    created_count: int
    completed_count: int | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "day": self.day.isoformat(),
            "created_count": self.created_count,
            "completed_count": self.completed_count,
        }


@dataclass(frozen=True, slots=True)
class OrganizationAnalyticsReport:
    """Complete tenant-scoped organization analytics summary."""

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
    metric_availability: MetricAvailability
    status_distribution: tuple[CountShare, ...]
    priority_distribution: tuple[CountShare, ...]
    overdue_metrics: OverdueMetrics
    cycle_time: CycleTimeMetrics
    project_summaries: tuple[ProjectSummary, ...]
    assignee_workloads: tuple[AssigneeWorkload, ...]
    daily_throughput: tuple[DailyThroughputPoint, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "organization_id": self.organization_id,
            "as_of_date": self.as_of_date.isoformat(),
            "window_start": self.window_start.isoformat() if self.window_start else None,
            "window_end": self.window_end.isoformat() if self.window_end else None,
            "total_projects": self.total_projects,
            "active_projects": self.active_projects,
            "total_tasks": self.total_tasks,
            "completion_rate_pct": self.completion_rate_pct,
            "total_estimated_hours": self.total_estimated_hours,
            "total_logged_hours": self.total_logged_hours,
            "metric_availability": self.metric_availability.to_dict(),
            "status_distribution": [item.to_dict() for item in self.status_distribution],
            "priority_distribution": [
                item.to_dict() for item in self.priority_distribution
            ],
            "overdue_metrics": self.overdue_metrics.to_dict(),
            "cycle_time": self.cycle_time.to_dict(),
            "project_summaries": [item.to_dict() for item in self.project_summaries],
            "assignee_workloads": [item.to_dict() for item in self.assignee_workloads],
            "daily_throughput": [item.to_dict() for item in self.daily_throughput],
        }
