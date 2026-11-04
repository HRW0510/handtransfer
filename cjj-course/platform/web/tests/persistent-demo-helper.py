"""Owned 046 helper: import the approved 045 Demo without changing server code."""
import json
from pathlib import Path
import sys

SERVER = Path(__file__).resolve().parents[2] / 'server'
sys.path.insert(0, str(SERVER))

from scripts.development_demo import Demo, free_port  # noqa: E402


def emit(value):
    print(json.dumps(value), flush=True)


try:
    with Demo(port=free_port()) as demo:
        for line in sys.stdin:
            try:
                command = json.loads(line).get('command')
                if command == 'restart':
                    demo.stop_api()
                    demo.start_api()
                    emit({'root_url': f'http://127.0.0.1:{demo.port}', 'restarted': True})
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
