FROM python:3.12-slim AS builder
WORKDIR /app/analytics-service
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY analytics-service/pyproject.toml analytics-service/README.md ./
COPY analytics-service/src ./src
RUN pip install --no-cache-dir ".[api]"

FROM python:3.12-slim AS runner
WORKDIR /app/analytics-service
ENV PATH="/opt/venv/bin:$PATH"
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1
RUN groupadd --system worksphere && useradd --system --gid worksphere worksphere
COPY --from=builder /opt/venv /opt/venv
COPY --chown=worksphere:worksphere analytics-service/src ./src
USER worksphere
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import os, urllib.request; port = os.environ.get('WORKSPHERE_ANALYTICS_PORT', '8000'); urllib.request.urlopen(f'http://127.0.0.1:{port}/api/v1/health', timeout=3)"
CMD ["python", "-m", "worksphere_analytics.api.main"]
