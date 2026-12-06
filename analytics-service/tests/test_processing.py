"""Unit tests for the WorkSphere A05 analytics processing package."""

from __future__ import annotations

import math
import sys
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parents[1] / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from worksphere_analytics import (
    AnalyticsValidationError,
    InvalidTimeRangeError,
    ProjectRecord,
    SourceCapabilities,
    TaskRecord,
    TenantBoundaryViolationError,
    TimeWindow,
    build_organization_analytics_report,
    compute_cycle_time_metrics,
    compute_overdue_metrics,
)

ORG_A = "11111111-1111-4111-8111-111111111111"
ORG_B = "22222222-2222-4222-8222-222222222222"
PROJ_1 = "33333333-3333-4333-8333-333333333331"
PROJ_2 = "33333333-3333-4333-8333-333333333332"
USER_1 = "44444444-4444-4444-8444-444444444441"
USER_2 = "44444444-4444-4444-8444-444444444442"


def _task_id(idx: int) -> str:
    return f"55555555-5555-4555-8555-{idx:012d}"


class AnalyticsProcessingTests(unittest.TestCase):
    def test_build_organization_analytics_report_normal_flow(self) -> None:
        projects = [
            ProjectRecord(
                project_id=PROJ_1,
                organization_id=ORG_A.upper(),
                name="Core Platform",
                status="active",
                created_at=datetime(2026, 11, 1, 9, 0, tzinfo=timezone.utc),
            ),
            ProjectRecord(
                project_id=PROJ_2,
                organization_id=ORG_A,
                name="Legacy Cleanup",
                status="archived",
                created_at=datetime(2026, 10, 1, 9, 0, tzinfo=timezone.utc),
                archived_at=datetime(2026, 11, 20, 18, 0, tzinfo=timezone.utc),
            ),
        ]

        tasks = [
            TaskRecord(
                task_id=_task_id(1),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Implement session middleware",
                status="done",
                priority="high",
                created_at=datetime(2026, 11, 28, 10, 0, tzinfo=timezone.utc),
                completed_at=datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc),
                assignee_user_id=USER_1,
                due_date=date(2026, 11, 30),
                estimated_hours=8.0,
                logged_hours=7.5,
            ),
            TaskRecord(
                task_id=_task_id(2),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Add RLS policies",
                status="done",
                priority="urgent",
                created_at=datetime(2026, 11, 29, 8, 0, tzinfo=timezone.utc),
                completed_at=datetime(2026, 11, 29, 20, 0, tzinfo=timezone.utc),
                assignee_user_id=USER_2,
                due_date=date(2026, 12, 1),
                estimated_hours=10.0,
                logged_hours=12.0,
            ),
            TaskRecord(
                task_id=_task_id(3),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Configure Redis queue",
                status="blocked",
                priority="normal",
                created_at=datetime(2026, 11, 29, 9, 0, tzinfo=timezone.utc),
                assignee_user_id=USER_1,
                due_date=date(2026, 11, 30),
                estimated_hours=4.0,
                logged_hours=1.5,
            ),
            TaskRecord(
                task_id=_task_id(4),
                organization_id=ORG_A,
                project_id=PROJ_2,
                title="Document runbook",
                status="todo",
                priority="low",
                created_at=datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc),
                assignee_user_id=None,
                due_date=date(2026, 12, 5),
                estimated_hours=3.0,
                logged_hours=0.0,
            ),
        ]

        window = TimeWindow(start_date=date(2026, 11, 28), end_date=date(2026, 11, 30))
        report = build_organization_analytics_report(
            organization_id=ORG_A,
            projects=projects,
            tasks=tasks,
            window=window,
            as_of_date=date(2026, 12, 2),
        )

        self.assertEqual(report.organization_id, ORG_A)
        self.assertEqual(report.total_projects, 2)
        self.assertEqual(report.active_projects, 1)
        self.assertEqual(report.total_tasks, 4)
        self.assertEqual(report.completion_rate_pct, 50.0)
        self.assertEqual(report.total_estimated_hours, 25.0)
        self.assertEqual(report.total_logged_hours, 21.0)

        status_map = {s.key: s for s in report.status_distribution}
        self.assertEqual(status_map["done"].count, 2)
        self.assertEqual(status_map["done"].percentage, 50.0)
        self.assertEqual(status_map["blocked"].count, 1)
        self.assertEqual(status_map["todo"].count, 1)
        self.assertEqual(status_map["in_progress"].count, 0)

        self.assertEqual(report.overdue_metrics.overdue_count, 1)
        self.assertEqual(report.overdue_metrics.due_within_7_days_count, 1)
        self.assertEqual(report.overdue_metrics.unassigned_open_count, 1)

        # Cycle times: 24.0h and 12.0h -> avg 18.0, median 18.0, p90 = 12 + 0.9*(24-12) = 22.8
        self.assertEqual(report.cycle_time.completed_sample_count, 2)
        self.assertEqual(report.cycle_time.average_hours, 18.0)
        self.assertEqual(report.cycle_time.median_hours, 18.0)
        self.assertEqual(report.cycle_time.p90_hours, 22.8)

        # Workloads sorted: USER_1, USER_2, then None (unassigned)
        self.assertEqual([w.assignee_user_id for w in report.assignee_workloads], [USER_1, USER_2, None])
        self.assertEqual(report.assignee_workloads[0].overdue_tasks, 1)
        self.assertEqual(report.assignee_workloads[0].blocked_tasks, 1)

        # Daily throughput over 3-day window
        self.assertEqual(len(report.daily_throughput), 3)
        self.assertEqual(report.daily_throughput[0].created_count, 1)
        self.assertEqual(report.daily_throughput[1].completed_count, 2)
        self.assertEqual(report.daily_throughput[2].created_count, 1)

        serialized = report.to_dict()
        self.assertEqual(serialized["organization_id"], ORG_A)
        self.assertEqual(serialized["cycle_time"]["p90_hours"], 22.8)
        self.assertEqual(
            serialized["metric_availability"],
            {
                "status_and_priority": "available",
                "overdue_and_unassigned": "available",
                "project_and_assignee_counts": "available",
                "daily_created_throughput": "available",
                "daily_completed_throughput": "available",
                "cycle_time": "available",
                "estimated_hours": "available",
                "logged_hours": "available",
            },
        )

    def test_unavailable_0006_fields_versus_actual_zero_hours_and_partial_sources(self) -> None:
        project = ProjectRecord(project_id=PROJ_1, organization_id=ORG_A, name="0006 Tenant")

        # 1) Migration 0006 source fields missing -> None + unavailable metadata (not 0.0 / 0)
        missing_source_tasks = [
            TaskRecord(
                task_id=_task_id(41),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Done without completed_at or hours",
                status="done",
                priority="high",
                created_at=datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc),
                completed_at=None,
                estimated_hours=None,
                logged_hours=None,
            )
        ]
        unavailable_report = build_organization_analytics_report(
            organization_id=ORG_A,
            projects=[project],
            tasks=missing_source_tasks,
            window=TimeWindow(start_date=date(2026, 12, 1), end_date=date(2026, 12, 1)),
            as_of_date=date(2026, 12, 2),
            source_capabilities=SourceCapabilities(
                has_completion_timestamps=False,
                has_estimated_hours=False,
                has_logged_hours=False,
            ),
        )
        self.assertEqual(unavailable_report.total_tasks, 1)
        self.assertEqual(unavailable_report.completion_rate_pct, 100.0)
        self.assertIsNone(unavailable_report.total_estimated_hours)
        self.assertIsNone(unavailable_report.total_logged_hours)
        self.assertIsNone(unavailable_report.project_summaries[0].estimated_hours)
        self.assertIsNone(unavailable_report.project_summaries[0].logged_hours)
        self.assertIsNone(unavailable_report.assignee_workloads[0].estimated_hours)
        self.assertIsNone(unavailable_report.assignee_workloads[0].logged_hours)
        self.assertIsNone(unavailable_report.cycle_time.average_hours)
        self.assertEqual(unavailable_report.daily_throughput[0].created_count, 1)
        self.assertIsNone(unavailable_report.daily_throughput[0].completed_count)
        self.assertEqual(unavailable_report.metric_availability.status_and_priority, "available")
        self.assertEqual(unavailable_report.metric_availability.daily_created_throughput, "available")
        self.assertEqual(unavailable_report.metric_availability.daily_completed_throughput, "unavailable")
        self.assertEqual(unavailable_report.metric_availability.cycle_time, "unavailable")
        self.assertEqual(unavailable_report.metric_availability.estimated_hours, "unavailable")
        self.assertEqual(unavailable_report.metric_availability.logged_hours, "unavailable")

        # 2) Explicit actual 0.0 hours must stay 0.0 + available (distinct from None / unavailable)
        explicit_zero_tasks = [
            TaskRecord(
                task_id=_task_id(42),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Zero-hour task",
                status="todo",
                priority="low",
                created_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
                estimated_hours=0.0,
                logged_hours=0.0,
            )
        ]
        zero_report = build_organization_analytics_report(
            organization_id=ORG_A,
            projects=[project],
            tasks=explicit_zero_tasks,
            window=TimeWindow(start_date=date(2026, 12, 1), end_date=date(2026, 12, 1)),
            as_of_date=date(2026, 12, 2),
            source_capabilities=SourceCapabilities(
                has_completion_timestamps=False,
                has_estimated_hours=True,
                has_logged_hours=True,
            ),
        )
        self.assertEqual(zero_report.total_estimated_hours, 0.0)
        self.assertEqual(zero_report.total_logged_hours, 0.0)
        self.assertEqual(zero_report.metric_availability.estimated_hours, "available")
        self.assertEqual(zero_report.metric_availability.logged_hours, "available")

        # 3) Mixed partial optional fields -> partial availability with non-None partial sums
        partial_tasks = [
            TaskRecord(
                task_id=_task_id(43),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="With estimate only",
                status="done",
                priority="normal",
                created_at=datetime(2026, 12, 1, 8, 0, tzinfo=timezone.utc),
                completed_at=datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc),
                estimated_hours=4.0,
                logged_hours=None,
            ),
            TaskRecord(
                task_id=_task_id(44),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="With logged hours only",
                status="done",
                priority="normal",
                created_at=datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc),
                completed_at=None,
                estimated_hours=None,
                logged_hours=2.0,
            ),
        ]
        partial_report = build_organization_analytics_report(
            organization_id=ORG_A,
            projects=[project],
            tasks=partial_tasks,
            window=TimeWindow(start_date=date(2026, 12, 1), end_date=date(2026, 12, 1)),
            as_of_date=date(2026, 12, 2),
        )
        self.assertEqual(partial_report.total_estimated_hours, 4.0)
        self.assertEqual(partial_report.total_logged_hours, 2.0)
        self.assertEqual(partial_report.metric_availability.estimated_hours, "partial")
        self.assertEqual(partial_report.metric_availability.logged_hours, "partial")
        self.assertEqual(partial_report.metric_availability.cycle_time, "partial")
        self.assertEqual(partial_report.metric_availability.daily_completed_throughput, "partial")

    def test_empty_dataset_handles_zero_division_cleanly(self) -> None:
        report = build_organization_analytics_report(
            organization_id=ORG_A,
            projects=[],
            tasks=[],
            window=TimeWindow(start_date=date(2026, 12, 1), end_date=date(2026, 12, 1)),
            as_of_date=date(2026, 12, 2),
        )
        self.assertEqual(report.total_projects, 0)
        self.assertEqual(report.total_tasks, 0)
        self.assertEqual(report.completion_rate_pct, 0.0)
        self.assertIsNone(report.cycle_time.average_hours)
        self.assertIsNone(report.cycle_time.median_hours)
        self.assertIsNone(report.cycle_time.p90_hours)
        self.assertEqual(len(report.daily_throughput), 1)
        self.assertTrue(all(item.percentage == 0.0 for item in report.status_distribution))

    def test_cross_tenant_records_fail_closed(self) -> None:
        foreign_project = ProjectRecord(
            project_id=PROJ_1, organization_id=ORG_B, name="Other Org"
        )
        with self.assertRaises(TenantBoundaryViolationError):
            build_organization_analytics_report(
                organization_id=ORG_A,
                projects=[foreign_project],
                tasks=[],
                as_of_date=date(2026, 12, 2),
            )

        valid_project = ProjectRecord(
            project_id=PROJ_1, organization_id=ORG_A, name="Tenant A"
        )
        foreign_task = TaskRecord(
            task_id=_task_id(10),
            organization_id=ORG_B,
            project_id=PROJ_1,
            title="Leaked task",
            status="todo",
            priority="normal",
            created_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
        )
        with self.assertRaises(TenantBoundaryViolationError):
            build_organization_analytics_report(
                organization_id=ORG_A,
                projects=[valid_project],
                tasks=[foreign_task],
                as_of_date=date(2026, 12, 2),
            )

        orphan_project_task = TaskRecord(
            task_id=_task_id(11),
            organization_id=ORG_A,
            project_id=PROJ_2,
            title="Unknown project",
            status="todo",
            priority="normal",
            created_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
        )
        with self.assertRaises(TenantBoundaryViolationError):
            build_organization_analytics_report(
                organization_id=ORG_A,
                projects=[valid_project],
                tasks=[orphan_project_task],
                as_of_date=date(2026, 12, 2),
            )

    def test_invalid_inputs_and_boundaries_rejected(self) -> None:
        with self.assertRaises(AnalyticsValidationError):
            ProjectRecord(project_id="not-a-uuid", organization_id=ORG_A, name="Bad")

        with self.assertRaises(AnalyticsValidationError):
            ProjectRecord(project_id=PROJ_1, organization_id=ORG_A, name="   ")

        with self.assertRaises(AnalyticsValidationError):
            ProjectRecord(
                project_id=PROJ_1,
                organization_id=ORG_A,
                name="Active with archive date",
                status="active",
                archived_at=datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc),
            )

        with self.assertRaises(AnalyticsValidationError):
            TaskRecord(
                task_id=_task_id(20),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Naive timestamp",
                status="todo",
                priority="normal",
                created_at=datetime(2026, 12, 1, 10, 0),  # naive
            )

        with self.assertRaises(AnalyticsValidationError):
            TaskRecord(
                task_id=_task_id(21),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Boolean hours",
                status="todo",
                priority="normal",
                created_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
                estimated_hours=True,  # type: ignore[arg-type]
            )

        with self.assertRaises(AnalyticsValidationError):
            TaskRecord(
                task_id=_task_id(22),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="NaN hours",
                status="todo",
                priority="normal",
                created_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
                logged_hours=math.nan,
            )

        with self.assertRaises(AnalyticsValidationError):
            TaskRecord(
                task_id=_task_id(23),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Completed on non-done",
                status="in_progress",
                priority="normal",
                created_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
                completed_at=datetime(2026, 12, 1, 11, 0, tzinfo=timezone.utc),
            )

        with self.assertRaises(InvalidTimeRangeError):
            TaskRecord(
                task_id=_task_id(24),
                organization_id=ORG_A,
                project_id=PROJ_1,
                title="Inverted completion",
                status="done",
                priority="normal",
                created_at=datetime(2026, 12, 2, 10, 0, tzinfo=timezone.utc),
                completed_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
            )

        with self.assertRaises(InvalidTimeRangeError):
            TimeWindow(start_date=date(2026, 12, 5), end_date=date(2026, 12, 1))

        with self.assertRaises(InvalidTimeRangeError):
            TimeWindow(
                start_date=date(2015, 1, 1),
                end_date=date(2015, 1, 1) + timedelta(days=3661),
            )

    def test_duplicate_ids_and_timezone_conversion(self) -> None:
        p1 = ProjectRecord(project_id=PROJ_1, organization_id=ORG_A, name="Proj 1")
        with self.assertRaises(AnalyticsValidationError):
            build_organization_analytics_report(
                organization_id=ORG_A,
                projects=[p1, p1],
                tasks=[],
                as_of_date=date(2026, 12, 2),
            )

        # Non-UTC offset is normalized to UTC cleanly for date/cycle time boundaries.
        plus5 = timezone(timedelta(hours=5))
        t_tz = TaskRecord(
            task_id=_task_id(30),
            organization_id=ORG_A,
            project_id=PROJ_1,
            title="Offset timestamp",
            status="done",
            priority="normal",
            created_at=datetime(2026, 12, 1, 2, 0, tzinfo=plus5),  # 2026-11-30 21:00 UTC
            completed_at=datetime(2026, 12, 1, 5, 30, tzinfo=plus5),  # 3.5h later
        )
        cycle = compute_cycle_time_metrics([t_tz])
        self.assertEqual(cycle.completed_sample_count, 1)
        self.assertEqual(cycle.average_hours, 3.5)
        self.assertEqual(cycle.p90_hours, 3.5)

        overdue = compute_overdue_metrics([t_tz], as_of_date=date(2026, 12, 10))
        self.assertEqual(overdue.overdue_count, 0)


if __name__ == "__main__":
    unittest.main()
