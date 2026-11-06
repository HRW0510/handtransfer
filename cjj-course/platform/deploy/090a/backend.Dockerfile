FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /opt/classroom/server
COPY platform/server/requirements.lock ./
RUN pip install --no-cache-dir -r requirements.lock && pip check \
    && groupadd --gid 10001 classroom \
    && useradd --uid 10001 --gid 10001 --no-create-home classroom

COPY platform/server/app ./app
COPY platform/server/migrations ./migrations
COPY platform/server/alembic.ini ./
COPY platform/server/scripts/__init__.py platform/server/scripts/development_demo.py platform/server/scripts/docker_demo.py ./scripts/
COPY platform/spec/openapi-v1.json platform/spec/events-v1.schema.json /opt/classroom/spec/
ENTRYPOINT ["python", "-m", "scripts.docker_demo"]
