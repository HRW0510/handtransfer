"""Supervise a single owned, resource-limited parser process."""
from contextlib import contextmanager
from dataclasses import asdict
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryFile
from threading import Event, Thread, Timer
import time

from .parser import Rejected, require


class LeaseLost(Exception):
    pass


@contextmanager
def windows_job(process, memory):
    if os.name != 'nt':
        yield
        return
    import ctypes as c
    from ctypes import wintypes as w

    class BasicLimits(c.Structure):
        _fields_ = [('process_time', c.c_longlong), ('job_time', c.c_longlong),
                    ('flags', w.DWORD), ('min_working_set', c.c_size_t),
                    ('max_working_set', c.c_size_t), ('active_processes', w.DWORD),
                    ('affinity', c.c_size_t), ('priority', w.DWORD), ('scheduling', w.DWORD)]

    class ExtendedLimits(c.Structure):
        _fields_ = [('basic', BasicLimits), ('io_counters', c.c_ulonglong * 6),
                    ('process_memory', c.c_size_t), ('job_memory', c.c_size_t),
                    ('peak_process', c.c_size_t), ('peak_job', c.c_size_t)]

    kernel = c.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateJobObjectW
    create.argtypes, create.restype = (w.LPVOID, w.LPCWSTR), w.HANDLE
    configure = kernel.SetInformationJobObject
    configure.argtypes = (w.HANDLE, c.c_int, w.LPVOID, w.DWORD)
    attach = kernel.AssignProcessToJobObject
    attach.argtypes = (w.HANDLE, w.HANDLE)
    close = kernel.CloseHandle
    close.argtypes = (w.HANDLE,)
    job = create(None, None)
    if not job:
        raise c.WinError(c.get_last_error())
    try:
        limits = ExtendedLimits()
        limits.basic.flags = 0x8 | 0x100 | 0x2000  # one process, process memory, kill on close
        limits.basic.active_processes = 1
        limits.process_memory = memory
        if not configure(job, 9, c.byref(limits), c.sizeof(limits)) or not attach(job, int(process._handle)):
            raise c.WinError(c.get_last_error())
        yield
    finally:
        close(job)


def isolated_parse(data, config, renew, stop, scratch):
    deadline = time.monotonic() + config.timeout_seconds
    # Child blocks on stdin until OS limits are attached. The output handle is
    # private and seekable; the parser itself caps the sole emitted JSON message.
    child = Path(__file__).with_name('parse_child.py')
    # A Windows venv launcher can spawn a second interpreter. Use the base
    # interpreter so the job contains the actual parser process.
    command = [sys._base_executable, '-I', '-S', '-B', str(child), json.dumps(asdict(config.limits)),
               str(config.memory_bytes), str(config.timeout_seconds)]
    env = {key: os.environ[key] for key in ('SystemRoot', 'WINDIR') if key in os.environ}
    with TemporaryFile(dir=scratch) as output:
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=output, stderr=subprocess.DEVNULL,
                                   env=env, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            with windows_job(process, config.memory_bytes):
                # communicate's initial pipe write can block, especially on
                # Windows. Use an owned feeder thread so the deadline still applies.
                timed_out = Event()

                def expire():
                    if process.poll() is None:
                        timed_out.set()
                        process.kill()

                def feed():
                    try:
                        with process.stdin:
                            process.stdin.write(data)
                    except OSError:
                        pass

                feeder = Thread(target=feed)
                feeder.start()
                watchdog = Timer(max(0, deadline - time.monotonic()), expire)
                watchdog.start()
                try:
                    next_renew = time.monotonic() + config.renew_seconds
                    while process.poll() is None:
                        now = time.monotonic()
                        if stop.is_set():
                            raise InterruptedError
                        if now >= deadline:
                            raise Rejected('PARSE_TIMEOUT')
                        if now >= next_renew:
                            if not renew():
                                raise LeaseLost
                            next_renew = time.monotonic() + config.renew_seconds
                        stop.wait(min(0.1, deadline - now))
                finally:
                    watchdog.cancel()
                    watchdog.join()
                    if process.poll() is None:
                        process.kill()
                    process.wait()
                    feeder.join()
            if timed_out.is_set() or process.returncode == 124:
                raise Rejected('PARSE_TIMEOUT')
            if process.returncode:
                raise OSError('Parser exited unexpectedly')
            output.seek(0)
            payload = output.read(max(config.limits.output_bytes, 128) + 1)
            require(len(payload) <= max(config.limits.output_bytes, 128), 'OUTPUT_LIMIT')
            try:
                result = json.loads(payload)
                if set(result) == {'error'} and isinstance(result['error'], str):
                    require(result['error'].isascii() and result['error'].replace('_', '').isalpha()
                            and len(result['error']) <= 64, 'INVALID_PARSE_RESULT')
                    raise Rejected(result['error'])
                require(set(result) == {'pages'} and len(payload) <= config.limits.output_bytes,
                        'INVALID_PARSE_RESULT')
                return result['pages']
            except (TypeError, ValueError) as exc:
                if isinstance(exc, Rejected):
                    raise
                raise Rejected('INVALID_PARSE_RESULT') from exc
        finally:
            if process.poll() is None:
                process.kill()
            process.wait()
            if not process.stdin.closed:
                process.stdin.close()
