"""Owned PostgreSQL, PPTX worker and legacy term-pack fixture for 048I."""
import json
import os
from pathlib import Path
import subprocess
import sys

from psycopg.types.json import Jsonb

sys.stdin.reconfigure(encoding='utf-8')
SERVER = Path(__file__).resolve().parents[2] / 'server'
sys.path.insert(0, str(SERVER))

from scripts.development_demo import Demo, free_port  # noqa: E402


class StudentDemo(Demo):
    def start_api(self):
        self.storage = self.path / 'pptx-storage'
        self.storage.mkdir()
        os.environ['CLASSROOM_PPTX_STORAGE_ROOT'] = str(self.storage)
        super().start_api()

    def parse_pptx(self):
        env = dict(os.environ, CLASSROOM_ENV='development', CLASSROOM_DEV_IDENTITY='true',
                   CLASSROOM_DATABASE_URL=self.dsn(True))
        with (self.path / 'worker.log').open('w', encoding='utf-8') as log:
            worker = subprocess.run([sys.executable, '-B', '-m', 'app.pptx.worker', '--enable', '--once'],
                                    cwd=SERVER, env=env, stdout=log, stderr=log, timeout=60,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
        return {'worker_exit': worker.returncode}

    def seed_legacy_reviews(self, room_id, entries):
        # 048G rejects these versions at creation. Exercise an older stored pack over real HTTP.
        with self.admin.transaction() as conn:
            room = conn.execute('SELECT * FROM classroom WHERE id=%s', (room_id,)).fetchone()
            assert room['status'] == 'not_started' and not room['term_usage']
            for entry in entries:
                assert entry['explanation_review'] in ('pending', 'rejected')
                conn.execute('INSERT INTO term_pack_entry VALUES (%s,%s,%s,%s,%s,%s)', (
                    room_id, room['term_pack_id'], room['course_id'], entry['term_id'],
                    entry['term_version'], Jsonb(entry)))
            conn.execute('UPDATE classroom SET term_usage=%s WHERE id=%s', (
                Jsonb([{'term_id': entry['term_id'], 'state': 'unseen'} for entry in entries]), room_id))
        return {'legacy_entries': len(entries)}


def emit(value):
    print(json.dumps(value), flush=True)


try:
    with StudentDemo(port=free_port()) as demo:
        for line in sys.stdin:
            try:
                request = json.loads(line)
                if request['command'] == 'parse':
                    emit(demo.parse_pptx())
                elif request['command'] == 'legacy':
                    emit(demo.seed_legacy_reviews(request['room_id'], request['entries']))
                else:
                    raise ValueError('Unknown 048I demo command')
            except Exception as error:
                emit({'error': type(error).__name__})
                break
except Exception as error:
    # Keep local DSN and process logs out of test evidence.
    emit({'error': type(error).__name__})
    sys.exit(1)
