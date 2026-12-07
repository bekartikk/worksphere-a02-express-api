"""Safe Uvicorn startup entrypoint for the WorkSphere FastAPI analytics service."""

from __future__ import annotations

import uvicorn

from .config import create_configured_app, load_runtime_config


def build_runtime_app():
    """Load validated runtime settings and build the FastAPI app (no wildcard CORS)."""
    config = load_runtime_config()
    return config, create_configured_app(config)


def run() -> None:
    """Start Uvicorn bound strictly to the validated host and port."""
    config, app = build_runtime_app()
    uvicorn.run(
        app,
        host=config.host,
        port=config.port,
        access_log=True,
        server_header=False,
        timeout_graceful_shutdown=10,
    )


if __name__ == "__main__":
    run()
