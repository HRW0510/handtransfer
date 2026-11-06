"""Initialize the dedicated Compose database, or launch a runtime service."""
import json
import os
from pathlib import Path
import sys

from alembic import command
from alembic.config import Config
from psycopg import sql
from psycopg.conninfo import make_conninfo
from sqlalchemy.engine import URL

from app.core.db import Database
from app.core.permissions import grant_runtime
from app.pptx.storage import storage_scope
from scripts.development_demo import freeze_demo_classroom, seed_demo_rows

SOCKET = '/var/run/postgresql'
DATABASE = 'classroom_demo'
ADMIN = 'classroom_admin'
RUNTIME = 'classroom_runtime'
PPTX_ROOT = Path('/var/lib/classroom-pptx')
RUNTIME_UID = 10001


def read_secret(name):
    value = (Path('/run/secrets') / name).read_text(encoding='utf-8').strip()
    if not value:
        raise ValueError('Empty deployment secret')
    return value


def dsn(user, password):
    return make_conninfo(host=SOCKET, port=5432, dbname=DATABASE, user=user, password=password)


def provision(conn, password):
    role = sql.Identifier(RUNTIME)
    exists = conn.execute('SELECT 1 FROM pg_roles WHERE rolname=%s', (RUNTIME,)).fetchone()
    if not exists:
        verifier = conn.pgconn.encrypt_password(password.encode(), RUNTIME.encode(), b'scram-sha-256').decode()
        conn.execute(sql.SQL('CREATE ROLE {} LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE '
                             'NOINHERIT NOREPLICATION NOBYPASSRLS').format(role, sql.Literal(verifier)))
    grant_runtime(conn, RUNTIME)


def seed_once(conn):
    conn.execute('''CREATE TABLE IF NOT EXISTS public.classroom_demo_seed (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        classroom_id text NOT NULL REFERENCES classroom_v1.classroom(id)
    )''')
    row = conn.execute('SELECT classroom_id FROM public.classroom_demo_seed WHERE singleton').fetchone()
    if row:
        return str(row['classroom_id'])
    ids = seed_demo_rows(conn)
    conn.execute(sql.SQL('SET LOCAL ROLE {}').format(sql.Identifier(RUNTIME)))
    classroom = freeze_demo_classroom(conn, ids)
    conn.execute('RESET ROLE')
    conn.execute('INSERT INTO public.classroom_demo_seed(classroom_id) VALUES (%s)', (classroom,))
    return classroom


def initialize():
    admin_password, runtime_password = read_secret('admin_password'), read_secret('runtime_password')
    admin = Database(dsn(ADMIN, admin_password))
    migration_url = URL.create('postgresql+psycopg', username=ADMIN, password=admin_password,
                               database=DATABASE, query={'host': SOCKET, 'port': '5432'})
    PPTX_ROOT.mkdir(exist_ok=True)
    os.chown(PPTX_ROOT, RUNTIME_UID, RUNTIME_UID)
    PPTX_ROOT.chmod(0o700)
    with admin.transaction() as conn:
        # Serialize this deployment's initializers, including the separate Alembic connection.
        conn.execute('SELECT pg_advisory_xact_lock(900901)')
        os.environ['CLASSROOM_MIGRATION_URL'] = migration_url.render_as_string(hide_password=False)
        try:
            command.upgrade(Config('alembic.ini'), 'head')
        finally:
            os.environ.pop('CLASSROOM_MIGRATION_URL', None)
        provision(conn, runtime_password)
        classroom = seed_once(conn)
    runtime = Database(dsn(RUNTIME, runtime_password))
    if not runtime.ready():
        raise RuntimeError('Runtime readiness failed')
    with runtime.transaction(snapshot=True) as conn:
        if not conn.execute('SELECT inet_server_addr() IS NULL AS local_socket').fetchone()['local_socket']:
            raise RuntimeError('Database must use the shared Unix socket')
        migration = conn.execute('SELECT version_num FROM public.alembic_version').fetchone()['version_num']
        scope = storage_scope(conn)
    print(json.dumps({'classroom': classroom, 'teacher': 'teacher-010c', 'student': 'student-010c',
                      'migration': migration, 'storage_scope': scope}), flush=True)


def main():
    commands = {
        'api': ['-m', 'uvicorn', 'app.main:create_application', '--factory', '--host', '0.0.0.0', '--port', '8010'],
        'worker': ['-m', 'app.pptx.worker', '--enable'],
    }
    action = sys.argv[1] if len(sys.argv) == 2 else ''
    try:
        if action == 'init':
            initialize()
        elif action in commands:
            os.environ['CLASSROOM_DATABASE_URL'] = dsn(RUNTIME, read_secret('runtime_password'))
            # Compose file secrets may be root-owned bind mounts. Drop privileges before exec.
            os.setgroups([])
            os.setgid(RUNTIME_UID)
            os.setuid(RUNTIME_UID)
            os.execv(sys.executable, [sys.executable, *commands[action]])
        else:
            raise ValueError('Use init, api or worker')
    except Exception as error:
        # Connection URLs and secret material must not be included in diagnostics.
        raise SystemExit(f'Compose demo {action or "entrypoint"} failed ({type(error).__name__})') from None


if __name__ == '__main__':
    main()
