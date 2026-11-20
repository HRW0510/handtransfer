"""Owned 045 Demo plus isolated PPTX storage and an explicitly enabled worker."""
import json
import os
from pathlib import Path
import subprocess
import sys

from psycopg.types.json import Jsonb

SERVER = Path(__file__).resolve().parents[2] / 'server'
sys.path.insert(0, str(SERVER))

from scripts.development_demo import Demo, free_port  # noqa: E402


def emit(value):
    print(json.dumps(value), flush=True)


class BrowserDemo(Demo):
    def start_api(self):
        self.pptx_root = self.path / 'pptx-storage'
        self.pptx_root.mkdir(exist_ok=True)
        os.environ['CLASSROOM_PPTX_STORAGE_ROOT'] = str(self.pptx_root)
        super().start_api()

    def worker_once(self):
        self.owned()
        env = dict(os.environ, CLASSROOM_ENV='development', CLASSROOM_DEV_IDENTITY='true',
                   CLASSROOM_DATABASE_URL=self.dsn(True),
                   CLASSROOM_PPTX_STORAGE_ROOT=str(self.pptx_root))
        with (self.path / 'pptx-worker.log').open('a', encoding='utf-8') as log:
            result = subprocess.run([sys.executable, '-B', '-m', 'app.pptx.worker', '--enable', '--once'],
                                    cwd=SERVER, env=env, stdout=log, stderr=log, timeout=60,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
        return {'worker_exit': result.returncode, 'explicit_enable': True, 'once': True,
                'private_storage': True}


try:
    with BrowserDemo(port=free_port()) as demo:
        for line in sys.stdin:
            try:
                request = json.loads(line)
                command = request.get('command')
                if command == 'restart':
                    demo.stop_api()
                    demo.start_api()
                    emit({'root_url': f'http://127.0.0.1:{demo.port}', 'restarted': True})
                elif command == 'worker_once':
                    emit(demo.worker_once())
                elif command == 'classroom_ids':
                    demo.owned()
                    with demo.runtime.transaction(snapshot=True) as conn:
                        rows = conn.execute('SELECT id FROM classroom WHERE lesson_id=%s ORDER BY id',
                                            (request.get('lesson_id', demo.ids['lesson']),)).fetchall()
                        emit({'classroom_ids': [row['id'] for row in rows]})
                elif command == 'seed_confirmed_sign':
                    # Test-only system record. Professional review still goes through the real API.
                    demo.owned()
                    resource_id = '048j-fixture-sign'
                    sign = dict(status='available', review='confirmed', resource_id=resource_id, resource_version=1)
                    with demo.admin.transaction() as conn:
                        conn.execute("""INSERT INTO media_resource
                            (resource_id, resource_version, course_id, object_key, media_type, size_bytes, sha256)
                            VALUES (%s, 1, %s, %s, 'video/mp4', 0, %s)""",
                                     (resource_id, demo.ids['course'], resource_id, '0' * 64))
                        term_id, version = request['term_id'], request['version']
                        inserted = conn.execute("""INSERT INTO term_version
                            (term_id, course_id, version, name, english, code, aliases, explanation,
                             explanation_review, inclusion, sign_resource, created_by, reviewed_by, reviewed_at)
                            SELECT term_id, course_id, version + 1, name, english, code, aliases, explanation,
                             explanation_review, inclusion, %s, created_by, reviewed_by, reviewed_at
                            FROM term_version WHERE term_id=%s AND course_id=%s AND version=%s AND explanation_review='confirmed'""",
                                               (Jsonb(sign), request['term_id'], demo.ids['course'], request['version']))
                        if inserted.rowcount != 1:
                            raise ValueError('Expected one owned confirmed term version')
                        conn.execute("""INSERT INTO term_source
                            (term_id, term_version, ppt_page_id, region_id, deck_version, quote)
                            SELECT term_id, term_version + 1, ppt_page_id, region_id, deck_version, quote
                            FROM term_source WHERE term_id=%s AND term_version=%s""", (term_id, version))
                        conn.execute('UPDATE term SET current_version=%s WHERE id=%s AND current_version=%s',
                                     (version + 1, term_id, version))
                    emit(sign)
                elif command == 'close':
                    break
                else:
                    emit({'error': 'unknown command'})
            except Exception as error:
                # Never serialize DSN/password/exception text.
                emit({'error': type(error).__name__})
except Exception as error:
    emit({'error': type(error).__name__})
    raise
