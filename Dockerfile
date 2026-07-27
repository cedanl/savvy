# Stage 1: Build frontend
FROM node:20-slim AS frontend
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci
COPY app/ .
RUN npm run build

# Stage 2: Production image
# hadolint ignore=DL3007
FROM python:3.13-slim
WORKDIR /
RUN apt-get update && \
    apt-get -y upgrade && \
    apt-get install -y --no-install-recommends \
        curl ca-certificates build-essential libffi-dev && \
    rm -rf /var/lib/apt/lists/* && \
    pip install --no-cache-dir uv && \
    useradd -m savvy && \
    mkdir /.cache /.venv && chmod 777 /.cache /.venv
COPY pyproject.toml uv.lock ./
COPY backend /backend
COPY --from=frontend /app/dist /app/dist
RUN chown -R savvy:savvy /app /backend /.cache /.venv
USER savvy
RUN uv sync --no-dev
EXPOSE 8000
CMD ["uv", "run", "uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
