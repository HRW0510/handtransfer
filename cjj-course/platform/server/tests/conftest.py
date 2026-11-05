import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import uuid
import psycopg
from psycopg import sql
import pytest
from alembic.config import Config
from alembic import command
from app.core.db import Database
from app.core.permissions import HISTORY_TABLES, grant_runtime

ROOT = Path(__file__).resolve().parents[1]
HISTORY = HISTORY_TABLES


class Cluster:
    def __init__(self):
        self.bin = Path(os.getenv('CLASSROOM_TEST_PG_BIN', str(ROOT / '.tools/pgsql/bin'))).resolve()
        if not (self.bin / 'initdb.exe').exists():
            pytest.skip('Isolated PostgreSQL binaries missing; set CLASSROOM_TEST_PG_BIN')
        self.path = (ROOT / '.test-runs' / ('010c-' + uuid.uuid4().hex)).resolve()
        self.path.mkdir(parents=True)
        (self.path / 'owned-by-010c').write_text('disposable', encoding='utf-8')
        self.data = self.path / 'data'
        self.password = secrets.token_hex(20)
        pw = self.path / 'pwfile'
        pw.write_text(self.password, encoding='utf-8')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.port = sock.getsockname()[1]
        self.run('initdb', '-D', str(self.data), '-U', 'c010c_admin', '--pwfile', str(pw),
                 '--auth-host=scram-sha-256', '--auth-local=trust', '--encoding=UTF8', '--locale=C')
        pw.unlink()
        self.started = False
        self.start()
        print(f'OWNED cluster={self.path.name} host=127.0.0.1 port={self.port}')
        with psycopg.connect(self.dsn('postgres'), autocommit=True) as conn:
            print('DATABASE ' + conn.execute('SELECT version()').fetchone()[0])
            conn.execute(sql.SQL('CREATE ROLE c010c_runtime LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT').format(sql.Literal(self.password)))

    def run(self, tool, *args):
        # A daemon can inherit pipe handles on Windows. Use a file so run()
        # waits for pg_ctl only, not for the lifetime of its postgres child.
        with (self.path / 'tools.log').open('a+', encoding='utf-8') as log:
            result = subprocess.run([str(self.bin / (tool + '.exe')), *args],
                                    stdout=log, stderr=log, timeout=60)
            log.seek(0)
            output = log.read()
        if result.returncode:
            raise RuntimeError(f'{tool} failed: {output}')
        return output

    def start(self):
        self.run('pg_ctl', '-D', str(self.data), '-l', str(self.path / 'postgres.log'),
                 '-o', f'-h 127.0.0.1 -p {self.port} -c timezone=UTC', '-w', 'start')
        self.started = True

    def stop(self):
        if self.started:
            self.run('pg_ctl', '-D', str(self.data), '-m', 'fast', '-w', 'stop')
            self.started = False

    def dsn(self, name, runtime=False):
        user = 'c010c_runtime' if runtime else 'c010c_admin'
        return f'postgresql://{user}:{self.password}@127.0.0.1:{self.port}/{name}'

    def clean(self):
        self.stop()
        # Check absolute boundary and ownership before recursive Windows deletion.
        root = (ROOT / '.test-runs').resolve()
        assert self.path.parent == root and (self.path / 'owned-by-010c').is_file()
        shutil.rmtree(self.path)


@pytest.fixture(scope='session')
def cluster():
    instance = Cluster()
    try:
        yield instance
    finally:
        instance.clean()


class TestDatabase:
    def __init__(self, cluster, name):
        self.cluster, self.name = cluster, name
        self.admin = Database(cluster.dsn(name))
        self.runtime = Database(cluster.dsn(name, True))

    def migrate(self, direction='upgrade', target=None):
        url = self.cluster.dsn(self.name).replace('postgresql://', 'postgresql+psycopg://')
        previous = os.environ.get('CLASSROOM_MIGRATION_URL')
        os.environ['CLASSROOM_MIGRATION_URL'] = url
        try:
            cfg = Config(str(ROOT / 'alembic.ini'))
            getattr(command, direction)(cfg, target or ('head' if direction == 'upgrade' else 'base'))
        finally:
            if previous is None:
                os.environ.pop('CLASSROOM_MIGRATION_URL', None)
            else:
                os.environ['CLASSROOM_MIGRATION_URL'] = previous


@pytest.fixture
def db(cluster):
    name = 'c010c_' + uuid.uuid4().hex
    with psycopg.connect(cluster.dsn('postgres'), autocommit=True) as conn:
        conn.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(name)))
    instance = TestDatabase(cluster, name)
    instance.migrate()
    with instance.admin.transaction() as conn:
        grant_runtime(conn, 'c010c_runtime')
    try:
        yield instance
    finally:
        with psycopg.connect(cluster.dsn('postgres'), autocommit=True) as conn:
            conn.execute(sql.SQL('DROP DATABASE {}').format(sql.Identifier(name)))
