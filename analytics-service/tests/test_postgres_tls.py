from __future__ import annotations

from pathlib import Path

import pytest

from worksphere_analytics.api.config import (
    AnalyticsConfigurationError,
    build_postgres_analytics_repository,
)


class _Cursor:
    def execute(self, *_args):
        return None

    def fetchone(self):
        return (1,)

    def close(self):
        return None


class _Connection:
    def cursor(self):
        return _Cursor()

    def close(self):
        return None


def test_psycopg_connection_enforces_hostname_and_certificate_verification_by_default() -> None:
    captured: dict[str, object] = {}

    def connect(url: str, **options: object) -> _Connection:
        captured["url"] = url
        captured.update(options)
        return _Connection()

    repository = build_postgres_analytics_repository(
        "postgresql://analytics:fixture@db.example.test:5432/worksphere",
        connection_factory=connect,
    )
    assert repository.ping() is True
    assert captured["sslmode"] == "verify-full"
    assert captured["url"] == "postgresql://analytics:fixture@db.example.test:5432/worksphere"
    assert "sslrootcert" not in captured


def test_psycopg_connection_uses_explicit_readable_ca_bundle(tmp_path: Path) -> None:
    ca_path = tmp_path / "root.crt"
    ca_path.write_text("test CA bundle", encoding="utf-8")
    captured: dict[str, object] = {}

    def connect(_url: str, **options: object) -> _Connection:
        captured.update(options)
        return _Connection()

    repository = build_postgres_analytics_repository(
        "postgresql://analytics@db.example.test/worksphere",
        connection_factory=connect,
        ca_cert_path=str(ca_path),
    )
    assert repository.ping() is True
    assert captured["sslmode"] == "verify-full"
    assert captured["sslrootcert"] == str(ca_path)


@pytest.mark.parametrize(
    "query",
    [
        "sslmode=disable",
        "sslmode=prefer",
        "sslmode=require",
        "sslmode=verify-ca",
        "sslmode=no-verify",
        "sslrootcert=%2Ftmp%2Fother.crt",
        "ssl=false",
    ],
)
def test_psycopg_rejects_tls_connection_string_overrides(query: str) -> None:
    with pytest.raises(AnalyticsConfigurationError):
        build_postgres_analytics_repository(
            f"postgresql://analytics@db.example.test/worksphere?{query}",
            connection_factory=lambda _url, **_options: _Connection(),
        )


def test_psycopg_rejects_invalid_custom_ca_path_and_keeps_tls_verified_without_one(
    tmp_path: Path,
) -> None:
    empty_ca = tmp_path / "empty.crt"
    empty_ca.write_text("", encoding="utf-8")
    with pytest.raises(AnalyticsConfigurationError, match="absolute path"):
        build_postgres_analytics_repository(
            "postgresql://analytics@db.example.test/worksphere",
            connection_factory=lambda _url, **_options: _Connection(),
            ca_cert_path="relative/root.crt",
        )
    with pytest.raises(AnalyticsConfigurationError, match="readable CA bundle"):
        build_postgres_analytics_repository(
            "postgresql://analytics@db.example.test/worksphere",
            connection_factory=lambda _url, **_options: _Connection(),
            ca_cert_path=str(tmp_path / "missing.crt"),
        )
    with pytest.raises(AnalyticsConfigurationError, match="readable CA bundle"):
        build_postgres_analytics_repository(
            "postgresql://analytics@db.example.test/worksphere",
            connection_factory=lambda _url, **_options: _Connection(),
            ca_cert_path=str(empty_ca),
        )

    captured: dict[str, object] = {}
    repository = build_postgres_analytics_repository(
        "postgresql://analytics@db.example.test/worksphere",
        connection_factory=lambda _url, **options: (captured.update(options) or _Connection()),
    )
    assert repository.ping() is True
    assert captured["sslmode"] == "verify-full"
