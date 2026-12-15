# Build with this directory as the context:
#   docker build -t analysis services/analysis
#   docker run -p 127.0.0.1:8791:8791 -e ANALYSIS_SECRET=... -e ANALYSIS_MASK_KEY=... -v analysis-data:/data analysis
FROM python:3.12-slim-bookworm

COPY --from=ghcr.io/astral-sh/uv:0.9.30 /uv /usr/local/bin/uv

WORKDIR /app
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PYTHON_DOWNLOADS=never \
    PYTHONUNBUFFERED=1 ANALYSIS_DATA_DIR=/data PORT=8791

# Dependencies first (cached layer), then the code.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
RUN uv sync --frozen --no-dev

EXPOSE 8791
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/healthz' % os.environ.get('PORT','8791'))" || exit 1
CMD ["/bin/sh", "-c", "exec /app/.venv/bin/uvicorn analysis.app:main --factory --host 0.0.0.0 --port ${PORT}"]
