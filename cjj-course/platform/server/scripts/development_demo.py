"""Explicit, fictional, owned PostgreSQL demo. Never accepts an existing DSN."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import time
import uuid

import httpx
import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb
from alembic import command
from alembic.config import Config
from app.core.db import Database
from app.core.permissions import grant_runtime
from app.classroom import service

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class Demo:
    def __init__(self, *, port=8010, keep_data=False, pg_bin=None):
        self.bin = Path(pg_bin or os.getenv('CLASSROOM_TEST_PG_BIN', str(ROOT / '.tools/pgsql/bin'))).resolve()
        self.path = (ROOT / '.test-runs' / ('demo045-' + uuid.uuid4().hex)).resolve()
        self.token = uuid.uuid4().hex
        self.password = secrets.token_hex(24)
        self.pg_port, self.port = free_port(), port
        self.name = 'demo045_' + uuid.uuid4().hex
        self.keep_data = keep_data
        self.pg_started = False
        self.api = None
        self.log = None

    def owned(self):
        if (self.path.parent != (ROOT / '.test-runs').resolve() or
                not self.path.name.startswith('demo045-') or self.path.is_symlink() or
                json.loads((self.path / 'owned-by-045.json').read_text())['token'] != self.token):
            raise RuntimeError('Ownership boundary rejected')

    def run(self, tool, *args):
        self.owned()
        with (self.path / 'tools.log').open('a', encoding='utf-8') as log:
            result = subprocess.run([str(self.bin / (tool + '.exe')), *args], stdout=log,
                                    stderr=log, timeout=60, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode:
            raise RuntimeError('Owned PostgreSQL tool failed; inspect local tools.log')

    def dsn(self, runtime=False, database=None):
        user = 'demo045_runtime' if runtime else 'demo045_admin'
        return f'postgresql://{user}:{self.password}@127.0.0.1:{self.pg_port}/{database or self.name}'

    def __enter__(self):
        if not all((self.bin / (name + '.exe')).is_file() for name in ('initdb', 'pg_ctl')):
            raise RuntimeError('Portable PostgreSQL tools missing; set CLASSROOM_TEST_PG_BIN. No service installed.')
        self.path.mkdir(parents=True)
        (self.path / 'owned-by-045.json').write_text(json.dumps({'token': self.token, 'database': self.name}), encoding='utf-8')
        try:
            pw = self.path / 'pwfile'
            pw.write_text(self.password, encoding='utf-8')
            try:
                self.run('initdb', '-D', str(self.path / 'data'), '-U', 'demo045_admin',
                         '--pwfile', str(pw), '--auth-host=scram-sha-256', '--auth-local=scram-sha-256',
                         '--encoding=UTF8', '--locale=C')
            finally:
                pw.unlink(missing_ok=True)
            self.run('pg_ctl', '-D', str(self.path / 'data'), '-l', str(self.path / 'postgres.log'),
                     '-o', f'-h 127.0.0.1 -p {self.pg_port} -c timezone=UTC', '-w', 'start')
            self.pg_started = True
            with psycopg.connect(self.dsn(database='postgres'), autocommit=True) as c:
                c.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(self.name)))
                c.execute(sql.SQL('CREATE ROLE demo045_runtime LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT').format(sql.Literal(self.password)))
            previous = os.environ.get('CLASSROOM_MIGRATION_URL')
            os.environ['CLASSROOM_MIGRATION_URL'] = self.dsn().replace('postgresql://', 'postgresql+psycopg://')
            try:
                command.upgrade(Config(str(ROOT / 'alembic.ini')), 'head')
            finally:
                if previous is None:
                    os.environ.pop('CLASSROOM_MIGRATION_URL', None)
                else:
                    os.environ['CLASSROOM_MIGRATION_URL'] = previous
            self.admin, self.runtime = Database(self.dsn()), Database(self.dsn(True))
            with self.admin.transaction() as c:
                grant_runtime(c, 'demo045_runtime')
            self.ids = seed_demo(self.admin, self.runtime)
            self.start_api()
            print(json.dumps({'owned_cluster': self.path.name, 'pg_port': self.pg_port,
                              'root_url': f'http://127.0.0.1:{self.port}', **self.ids}), flush=True)
            return self
        except BaseException:
            self.close()
            raise

    def start_api(self):
        self.owned()
        if self.api is not None:
            raise RuntimeError('Owned API already started')
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', self.port))
        env = dict(os.environ, CLASSROOM_ENV='development', CLASSROOM_DEV_IDENTITY='true',
                   CLASSROOM_DATABASE_URL=self.dsn(True), CLASSROOM_PORT=str(self.port))
        self.log = (self.path / 'api.log').open('a', encoding='utf-8')
        self.api = subprocess.Popen([sys.executable, '-m', 'app'], cwd=ROOT, env=env,
                                    stdout=self.log, stderr=self.log, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            for _ in range(150):
                if self.api.poll() is not None:
                    raise RuntimeError('Owned API exited; inspect local api.log')
                try:
                    r = httpx.get(f'http://127.0.0.1:{self.port}/readiness', timeout=.3)
                    # Verify our child is still alive, never treat an occupied port as ours.
                    if r.status_code == 200:
                        time.sleep(.1)
                        if self.api.poll() is None:
                            return
                except httpx.HTTPError:
                    pass
                time.sleep(.1)
            raise RuntimeError('Owned API readiness timed out')
        except BaseException:
            self.stop_api()
            raise

    def stop_api(self):
        if self.api is not None:
            if self.api.poll() is None:
                # Windows venv launchers may own a child interpreter. Stop only
                # this still-live Popen tree, including its inherited log handle.
                subprocess.run(['taskkill', '/PID', str(self.api.pid), '/T', '/F'],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               timeout=15, check=True, creationflags=subprocess.CREATE_NO_WINDOW)
            self.api.wait(timeout=15)
            self.api = None
        if self.log is not None:
            self.log.close()
            self.log = None

    def close(self):
        self.stop_api()
        if not self.path.exists():
            return
        self.owned()
        if self.pg_started or (self.path / 'data/postmaster.pid').exists():
            self.run('pg_ctl', '-D', str(self.path / 'data'), '-m', 'fast', '-w', 'stop')
            self.pg_started = False
        if not self.keep_data:
            self.owned()
            shutil.rmtree(self.path)
        print(json.dumps({'owned_cluster': self.path.name, 'api_stopped': True,
                          'pg_stopped': True, 'data_retained': self.keep_data}), flush=True)

    def __exit__(self, *args):
        self.close()


def seed_demo(admin, runtime):
    """Normalized fictional data; classroom freezing uses the approved service."""
    with admin.transaction() as c:
        ids = seed_demo_rows(c)
    with runtime.transaction() as c:
        ids['classroom'] = freeze_demo_classroom(c, ids)
    return ids


def seed_demo_rows(c):
    ids = {key: 'demo045-' + key for key in ('course', 'lesson', 'deck', 'file', 'page1', 'page2', 'term', 'quiz')}

    for uid in ('teacher-010c', 'student-010c'):
        c.execute("INSERT INTO user_mapping(id,provider,subject) VALUES (%s,'fictional',%s)", (uid, uid))
    c.execute("INSERT INTO course(id,owner_teacher_id,title) VALUES (%s,'teacher-010c','Fictional integration course')", (ids['course'],))
    for uid, role in [('teacher-010c','teacher'), ('student-010c','student')]:
        c.execute('INSERT INTO course_member(course_id,user_id,role) VALUES (%s,%s,%s)', (ids['course'],uid,role))
    c.execute("INSERT INTO lesson(id,course_id,title,planned_minutes) VALUES (%s,%s,'Fictional lesson',30)", (ids['lesson'],ids['course']))
    c.execute("INSERT INTO file_metadata(id,lesson_id,filename,media_type,size_bytes,sha256,object_key) VALUES (%s,%s,'fictional.pptx','application/octet-stream',1,%s,%s)", (ids['file'],ids['lesson'],'0'*64,'fictional/'+ids['file']))
    c.execute("INSERT INTO deck_version VALUES (%s,%s,1,%s,'ready',now())", (ids['lesson'],ids['deck'],ids['file']))
    for number in (1,2):
        page = ids['page'+str(number)]
        c.execute('INSERT INTO ppt_page(id,lesson_id,deck_id,deck_version,page_number,text,source_file_id) VALUES (%s,%s,%s,1,%s,%s,%s)', (page,ids['lesson'],ids['deck'],number,'Fictional source '+str(number),ids['file']))
        c.execute("INSERT INTO page_region VALUES (%s,'region','text',%s,0,0,1,1)", (page,'Fictional source '+str(number)))
    c.execute('INSERT INTO term VALUES (%s,%s,1)', (ids['term'],ids['course']))
    c.execute("""INSERT INTO term_version(term_id,course_id,version,name,english,code,aliases,explanation,explanation_review,inclusion,sign_resource,created_by,reviewed_by,reviewed_at)
        VALUES (%s,%s,1,'Fictional term','Term','','[]','Fictional explanation','confirmed','included',%s,'teacher-010c','teacher-010c',now())""", (ids['term'],ids['course'],Jsonb({'status':'missing','resource_id':None,'resource_version':None,'review':'pending'})))
    c.execute("INSERT INTO term_source VALUES (%s,1,%s,'region',1,'Fictional source 1')", (ids['term'],ids['page1']))
    c.execute("INSERT INTO term_review_audit VALUES (%s,%s,1,'teacher-010c','professional','confirmed',now())", (str(uuid.uuid4()),ids['term']))
    c.execute('INSERT INTO quiz VALUES (%s,%s,1)', (ids['quiz'],ids['lesson']))
    c.execute("INSERT INTO quiz_version(quiz_id,lesson_id,version,title,instruction,content,code,steps) VALUES (%s,%s,1,'Fictional quiz','Read','Example','','[]')", (ids['quiz'],ids['lesson']))
    c.execute('INSERT INTO quiz_page VALUES (%s,1,%s)', (ids['quiz'],ids['page1']))
    return ids


def freeze_demo_classroom(c, ids):
    _, classroom = service.create(c, 'teacher-010c', ids['lesson'], {
        'teacher_id':'teacher-010c', 'ppt_page_id':ids['page1'], 'deck_id':ids['deck'],
        'deck_version':1, 'term_refs':[{'term_id':ids['term'],'term_version':1}]}, 1)
    return classroom['id']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8010)
    parser.add_argument('--pg-bin')
    parser.add_argument('--keep-data', action='store_true', help='Retain owned data after stopping both processes')
    parser.add_argument('--duration', type=float, help='Stop after this many seconds; otherwise Ctrl+C')
    args = parser.parse_args()
    try:
        with Demo(port=args.port, keep_data=args.keep_data, pg_bin=args.pg_bin):
            end = time.monotonic() + args.duration if args.duration is not None else float('inf')
            while time.monotonic() < end:
                time.sleep(.2)
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
