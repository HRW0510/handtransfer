"""Stream local STT output into the classroom relay through a native pipe."""

import argparse
import os
from pathlib import Path
import subprocess
import sys


def stop(process):
    if process.poll() is None:
        if os.name == 'nt':
            # Windows venv launchers can have a separate interpreter child.
            subprocess.run(
                [str(Path(os.environ['SystemRoot']) / 'System32/taskkill.exe'),
                 '/PID', str(process.pid), '/T', '/F'],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        if process.poll() is None:
            process.terminate()
        process.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', required=True)
    parser.add_argument('--classroom', required=True)
    parser.add_argument('stt_args', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if len(args.stt_args) < 2 or args.stt_args[0] != '--':
        parser.error('pass local_stt.py arguments after --, e.g. -- --device 0')

    spike = Path(__file__).resolve().parent
    recognizer = subprocess.Popen(
        [sys.executable, '-B', str(spike / 'local_stt.py'), *args.stt_args[1:]],
        stdout=subprocess.PIPE,
    )
    relay = None
    try:
        with recognizer.stdout:
            relay = subprocess.Popen(
                [sys.executable, '-B', str(spike.parents[1] / 'scripts/live_caption_relay.py'),
                 '--base-url', args.base_url, '--classroom', args.classroom],
                stdin=recognizer.stdout,
            )
        result = relay.wait()
        return result or recognizer.wait()
    except KeyboardInterrupt:
        print('caption pipeline interrupted', file=sys.stderr, flush=True)
        return 130
    finally:
        if relay is not None:
            stop(relay)
        stop(recognizer)


if __name__ == '__main__':
    sys.exit(main())
