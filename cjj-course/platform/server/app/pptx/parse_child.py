"""Private subprocess entry point. The worker supplies only verified bytes."""
import json
import os
from pathlib import Path
import signal
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from app.pptx.parser import Limits, Rejected, parse


def main():
    limits = Limits(**json.loads(sys.argv[1]))
    memory, wall = int(sys.argv[2]), float(sys.argv[3])
    if os.name != 'nt':
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        # Also bounds an orphan if the supervisor itself dies during parsing.
        signal.signal(signal.SIGALRM, lambda *_: os._exit(124))
        signal.setitimer(signal.ITIMER_REAL, wall)

    def restrict(event, _args):
        if event.startswith(('socket.', 'subprocess.', 'os.exec', 'os.spawn', 'os.fork')):
            raise PermissionError('Parser process capability disabled')

    sys.addaudithook(restrict)
    try:
        data = sys.stdin.buffer.read(limits.input_bytes + 1)
        payload = json.dumps({'pages': parse(data, limits)}, ensure_ascii=False,
                             separators=(',', ':')).encode('utf-8')
        if len(payload) > limits.output_bytes:
            raise Rejected('OUTPUT_LIMIT')
    except Rejected as exc:
        payload = json.dumps({'error': str(exc)}).encode('ascii')
    except MemoryError:
        payload = b'{"error":"PARSE_MEMORY_LIMIT"}'
    sys.stdout.buffer.write(payload)


if __name__ == '__main__':
    main()
