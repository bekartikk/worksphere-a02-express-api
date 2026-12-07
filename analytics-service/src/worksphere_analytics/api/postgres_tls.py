"""Certificate-verifying PostgreSQL connection options for analytics."""

from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit


def verified_psycopg_options(database_url: str, ca_cert_path: str | None = None) -> dict[str, str]:
    """Require libpq chain and hostname verification, rejecting URL overrides."""
    try:
        parsed = urlsplit(database_url)
        if parsed.scheme not in {"postgres", "postgresql"} or not parsed.hostname:
            raise ValueError
        tls_query = [
            key
            for key, _ in parse_qsl(parsed.query, keep_blank_values=True)
            if key.lower().startswith("ssl")
        ]
        if tls_query:
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError(
            "WORKSPHERE_ANALYTICS_DATABASE_URL must be a valid PostgreSQL URL without TLS query parameters."
        ) from None

    options = {"sslmode": "verify-full"}
    if ca_cert_path:
        path = Path(ca_cert_path)
        if not path.is_absolute():
            raise ValueError(
                "WORKSPHERE_ANALYTICS_DATABASE_CA_CERT_PATH must be an absolute path."
            )
        if not path.is_file() or not os.access(path, os.R_OK) or path.stat().st_size == 0:
            raise ValueError(
                "WORKSPHERE_ANALYTICS_DATABASE_CA_CERT_PATH must identify a readable CA bundle file."
            )
        options["sslrootcert"] = str(path)
    return options
