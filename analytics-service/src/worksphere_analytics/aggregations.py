"""Tenant-scoped deterministic analytics and aggregation engine."""

from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from statistics import mean, median
from typing import Sequence

from .errors import AnalyticsValidationError, TenantBoundaryViolationError
from .models import (
    AssigneeWorkload,
    AvailabilityState,
    CountShare,
    CycleTimeMetrics,
    DailyThroughputPoint,
    MetricAvailability,
    OrganizationAnalyticsReport,
    OverdueMetrics,
    ProjectRecord,
    ProjectSummary,
    SourceCapabilities,
    TaskRecord,
    TimeWindow,
)
from .validation import (
    TASK_PRIORITIES,
    TASK_STATUSES,
    assert_single_tenant_scope,
    parse_date,
    parse_uuid,
)


def _round_two(value: float) -> float:
    return round(value, 2)


def _percentile_linear(sorted_values: list[float], percentile: float) -> float:
    """Compute linear-interpolated percentile (0 <= percentile <= 100) on non-empty sorted data."""
    if len(sorted_values) == 1:
        return sorted_values[0]
    rank = (percentile / 100.0) * (len(sorted_values) - 1)
    lower_idx = int(rank)
    upper_idx = min(lower_idx + 1, len(sorted_values) - 1)
    fraction = rank - lower_idx
    return sorted_values[lower_idx] + fraction * (
        sorted_values[upper_idx] - sorted_values[lower_idx]
    )


def _resolve_hours_sum(
    values: Sequence[float | None], *, supported: bool | None = None
) -> tuple[float | None, AvailabilityState]:
    """Sum available hour values without fabricating 0.0 for missing source columns."""
    if supported is False:
        return None, "unavailable"
    present = [v for v in values if v is not None]
    if not values:
        return 0.0, "available"
    if not present:
        return None, "unavailable"
    state: AvailabilityState = "available" if len(present) == len(values) else "partial"
    return _round_two(sum(present)), state


def _resolve_completion_availability(
    tasks: Sequence[TaskRecord], *, supported: bool | None = None
) -> AvailabilityState:
    if supported is False:
        return "unavailable"
    done_tasks = [t for t in tasks if t.status == "done"]
    if not done_tasks:
        return "available"
    timestamped = sum(1 for t in done_tasks if t.completed_at is not None)
    if timestamped == 0:
        return "unavailable"
    if timestamped < len(done_tasks):
        return "partial"
    return "available"


def filter_tasks_by_window(
    tasks: Sequence[TaskRecord], window: TimeWindow | None
) -> list[TaskRecord]:
    """Filter tasks whose UTC creation date falls inside the inclusive TimeWindow."""
    if window is None:
        return list(tasks)
    return [
        task
        for task in tasks
        if window.start_date <= task.created_at.date() <= window.end_date
    ]


def compute_distribution(
    values: Sequence[str], *, ordered_keys: tuple[str, ...]
) -> tuple[CountShare, ...]:
    """Compute counts and percentages for a fixed ordered category set."""
    total = len(values)
    counts = Counter(values)
    shares: list[CountShare] = []
    for key in ordered_keys:
        count = counts.get(key, 0)
        pct = _round_two((count / total) * 100.0) if total > 0 else 0.0
        shares.append(CountShare(key=key, count=count, percentage=pct))
    return tuple(shares)


def compute_status_distribution(tasks: Sequence[TaskRecord]) -> tuple[CountShare, ...]:
    """Compute task status distribution across canonical TASK_STATUSES."""
    return compute_distribution(
        [task.status for task in tasks], ordered_keys=TASK_STATUSES
    )


def compute_priority_distribution(tasks: Sequence[TaskRecord]) -> tuple[CountShare, ...]:
    """Compute task priority distribution across canonical TASK_PRIORITIES."""
    return compute_distribution(
        [task.priority for task in tasks], ordered_keys=TASK_PRIORITIES
    )


def compute_overdue_metrics(
    tasks: Sequence[TaskRecord], *, as_of_date: date
) -> OverdueMetrics:
    """Compute overdue, due-within-7-days, and unassigned open task counts."""
    normalized_as_of = parse_date(as_of_date, field_name="as_of_date")
    due_soon_limit = normalized_as_of + timedelta(days=7)

    overdue = 0
    due_soon = 0
    unassigned_open = 0

    for task in tasks:
        if task.status == "done":
            continue
        if task.assignee_user_id is None:
            unassigned_open += 1
        if task.due_date is not None:
            if task.due_date < normalized_as_of:
                overdue += 1
            elif normalized_as_of <= task.due_date <= due_soon_limit:
                due_soon += 1

    return OverdueMetrics(
        overdue_count=overdue,
        due_within_7_days_count=due_soon,
        unassigned_open_count=unassigned_open,
    )


def compute_cycle_time_metrics(tasks: Sequence[TaskRecord]) -> CycleTimeMetrics:
    """Compute average, median, and p90 cycle time in hours for completed tasks."""
    durations_hours = sorted(
        (task.completed_at - task.created_at).total_seconds() / 3600.0
        for task in tasks
        if task.status == "done" and task.completed_at is not None
    )
    if not durations_hours:
        return CycleTimeMetrics(
            completed_sample_count=0,
            average_hours=None,
            median_hours=None,
            p90_hours=None,
        )

    return CycleTimeMetrics(
        completed_sample_count=len(durations_hours),
        average_hours=_round_two(mean(durations_hours)),
        median_hours=_round_two(median(durations_hours)),
        p90_hours=_round_two(_percentile_linear(durations_hours, 90.0)),
    )


def compute_assignee_workloads(
    tasks: Sequence[TaskRecord],
    *,
    as_of_date: date,
    source_capabilities: SourceCapabilities | None = None,
) -> tuple[AssigneeWorkload, ...]:
    """Aggregate task counts and hours grouped deterministically by assignee_user_id."""
    normalized_as_of = parse_date(as_of_date, field_name="as_of_date")
    caps = source_capabilities or SourceCapabilities()
    grouped: dict[str | None, list[TaskRecord]] = defaultdict(list)
    for task in tasks:
        grouped[task.assignee_user_id].append(task)

    workloads: list[AssigneeWorkload] = []
    sorted_keys = sorted(grouped.keys(), key=lambda uid: (uid is None, uid or ""))
    for assignee_id in sorted_keys:
        bucket = grouped[assignee_id]
        done_count = sum(1 for t in bucket if t.status == "done")
        blocked_count = sum(1 for t in bucket if t.status == "blocked")
        open_count = len(bucket) - done_count
        overdue_count = sum(
            1
            for t in bucket
            if t.status != "done" and t.due_date is not None and t.due_date < normalized_as_of
        )
        est_hours, _ = _resolve_hours_sum(
            [t.estimated_hours for t in bucket], supported=caps.has_estimated_hours
        )
        log_hours, _ = _resolve_hours_sum(
            [t.logged_hours for t in bucket], supported=caps.has_logged_hours
        )
        workloads.append(
            AssigneeWorkload(
                assignee_user_id=assignee_id,
                total_tasks=len(bucket),
                open_tasks=open_count,
                blocked_tasks=blocked_count,
                done_tasks=done_count,
                overdue_tasks=overdue_count,
                estimated_hours=est_hours,
                logged_hours=log_hours,
            )
        )
    return tuple(workloads)


def compute_project_summaries(
    projects: Sequence[ProjectRecord],
    tasks: Sequence[TaskRecord],
    *,
    as_of_date: date,
    strict_projects: bool = True,
    source_capabilities: SourceCapabilities | None = None,
) -> tuple[ProjectSummary, ...]:
    """Compute per-project progress and risk metrics sorted deterministically by project_id."""
    normalized_as_of = parse_date(as_of_date, field_name="as_of_date")
    caps = source_capabilities or SourceCapabilities()
    project_map: dict[str, ProjectRecord] = {}
    for project in projects:
        if project.project_id in project_map:
            raise AnalyticsValidationError(
                f"Duplicate project_id '{project.project_id}' in input projects."
            )
        project_map[project.project_id] = project

    tasks_by_project: dict[str, list[TaskRecord]] = defaultdict(list)
    for task in tasks:
        if strict_projects and task.project_id not in project_map:
            raise TenantBoundaryViolationError(
                f"Task '{task.task_id}' references unknown or out-of-scope project '{task.project_id}'."
            )
        tasks_by_project[task.project_id].append(task)

    summaries: list[ProjectSummary] = []
    for project_id in sorted(project_map.keys()):
        project = project_map[project_id]
        bucket = tasks_by_project.get(project_id, [])
        total = len(bucket)
        done = sum(1 for t in bucket if t.status == "done")
        blocked = sum(1 for t in bucket if t.status == "blocked")
        overdue = sum(
            1
            for t in bucket
            if t.status != "done" and t.due_date is not None and t.due_date < normalized_as_of
        )
        completion_pct = _round_two((done / total) * 100.0) if total > 0 else 0.0
        est_hours, _ = _resolve_hours_sum(
            [t.estimated_hours for t in bucket], supported=caps.has_estimated_hours
        )
        log_hours, _ = _resolve_hours_sum(
            [t.logged_hours for t in bucket], supported=caps.has_logged_hours
        )
        summaries.append(
            ProjectSummary(
                project_id=project.project_id,
                name=project.name,
                status=project.status,
                total_tasks=total,
                done_tasks=done,
                blocked_tasks=blocked,
                overdue_tasks=overdue,
                completion_rate_pct=completion_pct,
                estimated_hours=est_hours,
                logged_hours=log_hours,
            )
        )
    return tuple(summaries)


def compute_daily_throughput(
    tasks: Sequence[TaskRecord],
    *,
    window: TimeWindow | None,
    completion_timestamps_available: bool = True,
) -> tuple[DailyThroughputPoint, ...]:
    """Compute daily created vs completed task counts over the window or observed dates."""
    created_counts: Counter[date] = Counter(t.created_at.date() for t in tasks)
    completed_counts: Counter[date] = Counter(
        t.completed_at.date()
        for t in tasks
        if t.status == "done" and t.completed_at is not None
    )

    if window is not None:
        points: list[DailyThroughputPoint] = []
        cursor = window.start_date
        while cursor <= window.end_date:
            points.append(
                DailyThroughputPoint(
                    day=cursor,
                    created_count=created_counts.get(cursor, 0),
                    completed_count=(
                        completed_counts.get(cursor, 0)
                        if completion_timestamps_available
                        else None
                    ),
                )
            )
            cursor += timedelta(days=1)
        return tuple(points)

    observed_days = sorted(set(created_counts.keys()) | set(completed_counts.keys()))
    return tuple(
        DailyThroughputPoint(
            day=day,
            created_count=created_counts.get(day, 0),
            completed_count=(
                completed_counts.get(day, 0)
                if completion_timestamps_available
                else None
            ),
        )
        for day in observed_days
    )


def build_organization_analytics_report(
    *,
    organization_id: str,
    projects: Sequence[ProjectRecord],
    tasks: Sequence[TaskRecord],
    window: TimeWindow | None = None,
    as_of_date: date | None = None,
    strict_projects: bool = True,
    source_capabilities: SourceCapabilities | None = None,
) -> OrganizationAnalyticsReport:
    """Validate single-tenant isolation and compute a full OrganizationAnalyticsReport."""
    canonical_org_id = parse_uuid(organization_id, field_name="organization_id")
    assert_single_tenant_scope(canonical_org_id, projects, record_label="project")
    assert_single_tenant_scope(canonical_org_id, tasks, record_label="task")

    caps = source_capabilities or SourceCapabilities()
    effective_as_of = (
        parse_date(as_of_date, field_name="as_of_date")
        if as_of_date is not None
        else datetime.now(timezone.utc).date()
    )

    project_ids = {p.project_id for p in projects}
    if strict_projects:
        for task in tasks:
            if task.project_id not in project_ids:
                raise TenantBoundaryViolationError(
                    f"Task '{task.task_id}' references unknown or out-of-scope project '{task.project_id}'."
                )

    seen_task_ids: set[str] = set()
    for task in tasks:
        if task.task_id in seen_task_ids:
            raise AnalyticsValidationError(
                f"Duplicate task_id '{task.task_id}' in input tasks."
            )
        seen_task_ids.add(task.task_id)

    scoped_tasks = filter_tasks_by_window(tasks, window)
    total_tasks = len(scoped_tasks)
    done_tasks = sum(1 for t in scoped_tasks if t.status == "done")
    completion_pct = _round_two((done_tasks / total_tasks) * 100.0) if total_tasks > 0 else 0.0

    total_est, est_state = _resolve_hours_sum(
        [t.estimated_hours for t in scoped_tasks], supported=caps.has_estimated_hours
    )
    total_log, log_state = _resolve_hours_sum(
        [t.logged_hours for t in scoped_tasks], supported=caps.has_logged_hours
    )

    throughput_source = tasks if window is not None else scoped_tasks
    completion_state = _resolve_completion_availability(
        throughput_source, supported=caps.has_completion_timestamps
    )
    cycle_time_state = _resolve_completion_availability(
        scoped_tasks, supported=caps.has_completion_timestamps
    )
    completion_ts_available = completion_state != "unavailable"

    availability = MetricAvailability(
        status_and_priority="available",
        overdue_and_unassigned="available",
        project_and_assignee_counts="available",
        daily_created_throughput="available",
        daily_completed_throughput=completion_state,
        cycle_time=cycle_time_state,
        estimated_hours=est_state,
        logged_hours=log_state,
    )

    return OrganizationAnalyticsReport(
        organization_id=canonical_org_id,
        as_of_date=effective_as_of,
        window_start=window.start_date if window is not None else None,
        window_end=window.end_date if window is not None else None,
        total_projects=len(projects),
        active_projects=sum(1 for p in projects if p.status == "active"),
        total_tasks=total_tasks,
        completion_rate_pct=completion_pct,
        total_estimated_hours=total_est,
        total_logged_hours=total_log,
        metric_availability=availability,
        status_distribution=compute_status_distribution(scoped_tasks),
        priority_distribution=compute_priority_distribution(scoped_tasks),
        overdue_metrics=compute_overdue_metrics(
            scoped_tasks, as_of_date=effective_as_of
        ),
        cycle_time=compute_cycle_time_metrics(scoped_tasks),
        project_summaries=compute_project_summaries(
            projects,
            scoped_tasks,
            as_of_date=effective_as_of,
            strict_projects=strict_projects,
            source_capabilities=caps,
        ),
        assignee_workloads=compute_assignee_workloads(
            scoped_tasks,
            as_of_date=effective_as_of,
            source_capabilities=caps,
        ),
        daily_throughput=compute_daily_throughput(
            throughput_source,
            window=window,
            completion_timestamps_available=completion_ts_available,
        ),
    )
