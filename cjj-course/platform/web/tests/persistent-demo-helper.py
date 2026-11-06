"""Owned browser helper: 045 Demo plus optional private PPTX storage and explicit worker."""
import json
import os
from pathlib import Path
import subprocess
import sys

SERVER = Path(__file__).resolve().parents[2] / 'server'
sys.path.insert(0, str(SERVER))

from scripts.development_demo import Demo, free_port  # noqa: E402


def emit(value):
    print(json.dumps(value), flush=True)


class BrowserDemo(Demo):
    def start_api(self):
        # This directory lives inside the Demo ownership marker boundary and is
        # removed by Demo.close(). Credentials remain in this helper process.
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
                                    cwd=SERVER, env=env, stdout=log, stderr=log,
                                    timeout=60, creationflags=subprocess.CREATE_NO_WINDOW)
        return {'worker_exit': result.returncode, 'worker_mode': 'explicit --enable --once'}


try:
    with BrowserDemo(port=free_port()) as demo:
        for line in sys.stdin:
            try:
                command = json.loads(line).get('command')
                if command == 'restart':
                    demo.stop_api()
                    demo.start_api()
                    emit({'root_url': f'http://127.0.0.1:{demo.port}', 'restarted': True})
                elif command == 'worker_once':
                    result = demo.worker_once()
                    if result['worker_exit'] != 0:
                        emit({'error': 'WorkerFailed'})
                    else:
                        emit(result)
                elif command == 'close':
                    break
                else:
                    emit({'error': 'unknown command'})
            except Exception as error:
                # Never serialize exception text: local tool errors can contain paths or configuration.
                emit({'error': type(error).__name__})
except Exception as error:
    emit({'error': type(error).__name__})
    raise
