"""Safe read-only live-integration preflight check for WorkSphere Analytics (A06).

Verifies environment configuration (without printing values), PostgreSQL
read-only connectivity (database, role, server version only), and Redis PING.
Does not modify schemas or data, and clearly distinguishes dependency
reachability from an authenticated end-to-end analytics HTTP request.
"""

from __future__ import annotations

import importlib
import json
import os
import re
import sys
from typing import Any, Callable, Mapping

from .config import AnalyticsConfigurationError, load_runtime_config
from .postgres_tls import verified_psycopg_options

_EXPECTED_ANALYTICS_ROLE = "worksphere_app"

_PREFLIGHT_PG_SQL = """
SELECT
  current_database() AS database_name,
  session_user AS connected_role,
  version() AS server_version,
  CASE
    WHEN pg_catalog.to_regnamespace('worksphere_auth') IS NULL THEN false
    ELSE pg_catalog.has_schema_privilege(session_user, pg_catalog.to_regnamespace('worksphere_auth'), 'USAGE')
  END AS auth_schema_usage,
  CASE
    WHEN pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)') IS NULL THEN false
    ELSE pg_catalog.has_function_privilege(
      session_user,
      pg_catalog.to_regprocedure('worksphere_auth.is_current_member(uuid)'),
      'EXECUTE'
    )
  END AS is_current_member_execute,
  CASE
    WHEN pg_catalog.to_regclass('public.projects') IS NULL THEN false
    ELSE pg_catalog.has_table_privilege(session_user, pg_catalog.to_regclass('public.projects'), 'SELECT')
  END AS projects_select,
  CASE
    WHEN pg_catalog.to_regclass('public.tasks') IS NULL THEN false
    ELSE pg_catalog.has_table_privilege(session_user, pg_catalog.to_regclass('public.tasks'), 'SELECT')
  END AS tasks_select
""".strip()
_URL_SECRET_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9+.-]*://\S+")
_USERINFO_SECRET_RE = re.compile(r"[^\s:@/]+:[^\s@/]+@[^\s]+")
_KV_SECRET_RE = re.compile(
    r"(?i)\b(password|passwd|secret|token|hmac|authorization)\s*=\s*\S+"
)


def sanitize_preflight_error(exc: Exception) -> str:
    """Strip connection URIs, userinfo credentials, and secret key=value pairs from errors."""
    text = f"{type(exc).__name__}: {exc}"
    text = _URL_SECRET_RE.sub("<redacted-url>", text)
    text = _USERINFO_SECRET_RE.sub("<redacted-credentials>", text)
    text = _KV_SECRET_RE.sub(r"\1=<redacted>", text)
    return text


def run_analytics_preflight(
    environ: Mapping[str, str] | None = None,
    *,
    db_connection_factory: Callable[[str], Any] | None = None,
    redis_client_factory: Callable[[str], Any] | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Run read-only A06 dependency preflight checks without printing secrets."""
    source = os.environ if environ is None else environ

    env_report: dict[str, Any] = {
        "WORKSPHERE_ENV": source.get("WORKSPHERE_ENV", "").strip() or None,
        "WORKSPHERE_ANALYTICS_ISSUER_SET": bool(source.get("WORKSPHERE_ANALYTICS_ISSUER", "").strip()),
        "WORKSPHERE_ANALYTICS_AUDIENCE_SET": bool(source.get("WORKSPHERE_ANALYTICS_AUDIENCE", "").strip()),
        "WORKSPHERE_ANALYTICS_HMAC_KEY_ID_SET": bool(source.get("WORKSPHERE_ANALYTICS_HMAC_KEY_ID", "").strip()),
        "WORKSPHERE_ANALYTICS_HMAC_KEY_SET": bool(source.get("WORKSPHERE_ANALYTICS_HMAC_KEY", "").strip()),
        "WORKSPHERE_ANALYTICS_DATABASE_URL_SET": bool(source.get("WORKSPHERE_ANALYTICS_DATABASE_URL", "").strip()),
        "WORKSPHERE_ANALYTICS_REDIS_URL_SET": bool(source.get("WORKSPHERE_ANALYTICS_REDIS_URL", "").strip()),
    }

    try:
        config = load_runtime_config(source)
    except AnalyticsConfigurationError as exc:
        return False, {
            "service": "worksphere-analytics",
            "ok": False,
            "stage": "config",
            "env": env_report,
            "error": str(exc),
            "dependency_reachability_only": True,
            "authenticated_analytics_verified": False,
        }

    missing_live: list[str] = []
    if not config.signing_keys:
        missing_live.append("WORKSPHERE_ANALYTICS_HMAC_KEY_ID / WORKSPHERE_ANALYTICS_HMAC_KEY")
    if not config.database_url:
        missing_live.append("WORKSPHERE_ANALYTICS_DATABASE_URL")
    if not config.redis_url:
        missing_live.append("WORKSPHERE_ANALYTICS_REDIS_URL")
    if missing_live:
        return False, {
            "service": "worksphere-analytics",
            "ok": False,
            "stage": "config",
            "env": env_report,
            "error": f"Missing required live integration variables: {', '.join(missing_live)}.",
            "dependency_reachability_only": True,
            "authenticated_analytics_verified": False,
        }

    postgres_result: dict[str, Any] = {"ok": False}
    conn = None
    cursor = None
    tx_started = False
    try:
        tls_options = verified_psycopg_options(
            config.database_url, config.database_ca_cert_path
        )
        if db_connection_factory is not None:
            conn = db_connection_factory(config.database_url, **tls_options)
        else:
            psycopg_module = importlib.import_module("psycopg")
            conn = psycopg_module.connect(
                config.database_url, connect_timeout=5, **tls_options
            )
        cursor = conn.cursor()
        cursor.execute("BEGIN READ ONLY")
        tx_started = True
        cursor.execute(
            "SELECT set_config('statement_timeout', %s, true)",
            (f"{config.db_statement_timeout_ms}ms",),
        )
        cursor.execute(_PREFLIGHT_PG_SQL)
        row = cursor.fetchone()
        cursor.execute("ROLLBACK")
        tx_started = False
        if row is None:
            raise RuntimeError("PostgreSQL preflight query returned no row.")
        if isinstance(row, dict):
            db_name = row.get("database_name")
            role_name = row.get("connected_role")
            server_version = row.get("server_version")
            auth_schema_usage = bool(row.get("auth_schema_usage"))
            is_current_member_execute = bool(row.get("is_current_member_execute"))
            projects_select = bool(row.get("projects_select"))
            tasks_select = bool(row.get("tasks_select"))
        else:
            (
                db_name,
                role_name,
                server_version,
                auth_schema_usage,
                is_current_member_execute,
                projects_select,
                tasks_select,
            ) = row
            auth_schema_usage = bool(auth_schema_usage)
            is_current_member_execute = bool(is_current_member_execute)
            projects_select = bool(projects_select)
            tasks_select = bool(tasks_select)
        role_str = str(role_name)
        role_matches = role_str == _EXPECTED_ANALYTICS_ROLE
        pg_ok = (
            role_matches
            and auth_schema_usage
            and is_current_member_execute
            and projects_select
            and tasks_select
        )
        postgres_result = {
            "ok": pg_ok,
            "database": str(db_name),
            "role": role_str,
            "expected_role": _EXPECTED_ANALYTICS_ROLE,
            "role_matches": role_matches,
            "server_version": str(server_version),
            "auth_schema_usage": auth_schema_usage,
            "is_current_member_execute": is_current_member_execute,
            "projects_select": projects_select,
            "tasks_select": tasks_select,
            "statement_timeout_ms": config.db_statement_timeout_ms,
        }
    except Exception as exc:
        if tx_started and cursor is not None:
            try:
                cursor.execute("ROLLBACK")
            except Exception:
                pass
        postgres_result = {
            "ok": False,
            "error": sanitize_preflight_error(exc),
        }
    finally:
        if cursor is not None:
            try:
                cursor.close()
            except Exception:
                pass
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    redis_result: dict[str, Any] = {"ok": False}
    redis_client = None
    try:
        if redis_client_factory is not None:
            redis_client = redis_client_factory(config.redis_url)
        else:
            redis_module = importlib.import_module("redis")
            redis_client = redis_module.Redis.from_url(
                config.redis_url,
                socket_connect_timeout=2.0,
                socket_timeout=2.0,
            )
        pong = bool(redis_client.ping())
        redis_result = {"ok": pong, "ping": "PONG" if pong else "unexpected"}
    except Exception as exc:
        redis_result = {"ok": False, "error": sanitize_preflight_error(exc)}
    finally:
        if redis_client is not None and callable(getattr(redis_client, "close", None)):
            try:
                redis_client.close()
            except Exception:
                pass

    overall_ok = bool(postgres_result.get("ok")) and bool(redis_result.get("ok"))
    return overall_ok, {
        "service": "worksphere-analytics",
        "ok": overall_ok,
        "env": env_report,
        "postgres": postgres_result,
        "redis": redis_result,
        "dependency_reachability_only": True,
        "authenticated_analytics_verified": False,
        "note": (
            "Dependency reachability checks do not verify an authenticated HTTP analytics "
            "request. To verify tenant RLS snapshot queries, supply an existing "
            "organization UUID and active session token hash locally via environment variables."
        ),
    }


def main() -> int:
    ok, report = run_analytics_preflight()
    print(json.dumps(report, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
