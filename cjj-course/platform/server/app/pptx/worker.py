"""Explicit local development worker for queued PPTX imports."""
import argparse
from dataclasses import dataclass, fields
import logging
import math
import os
import signal
from threading import Event

import psycopg

from app.core.config import Settings
from app.core.db import Database
from . import queue
from .isolation import LeaseLost, isolated_parse
from .parser import Limits, Rejected
from .source import verified_bytes
from .storage import storage_root

LOG = logging.getLogger(__name__)


@dataclass(frozen=True)
class WorkerConfig:
    limits: Limits = Limits()
    lease_seconds: float = 30
    renew_seconds: float = 10
    max_attempts: int = 3
    backoff_seconds: tuple = (5, 15)
    timeout_seconds: float = 10
    poll_seconds: float = 0.5
    memory_bytes: int = 256 * 1024**2

    def __post_init__(self):
        durations = (self.lease_seconds, self.renew_seconds, self.timeout_seconds,
                     self.poll_seconds, *self.backoff_seconds)
        if (any(not math.isfinite(value) or value <= 0 for value in durations)
                or not self.renew_seconds < self.lease_seconds
                or not 1 <= self.max_attempts <= 2**31 - 1
                or not self.backoff_seconds or self.memory_bytes < 32 * 1024**2
                or min(vars(self.limits).values()) < 1):
            raise ValueError('Invalid PPTX worker settings')

    @classmethod
    def from_env(cls):
        def get(name, default, convert):
            return convert(os.environ.get('CLASSROOM_PPTX_' + name.upper(), str(default)))

        defaults = cls()
        limits = Limits(**{field.name: get('parse_' + field.name, field.default, int)
                           for field in fields(Limits)})
        backoff = os.getenv('CLASSROOM_PPTX_BACKOFF_SECONDS', '5,15')
        overrides = {name: get(name, getattr(defaults, name), convert) for name, convert in
                     (('lease_seconds', float), ('renew_seconds', float), ('timeout_seconds', float),
                      ('poll_seconds', float), ('max_attempts', int), ('memory_bytes', int))}
        return cls(limits=limits, backoff_seconds=tuple(map(float, backoff.split(','))), **overrides)


class Worker:
    def __init__(self, db, root, config, stop):
        self.db, self.root, self.config, self.stop = db, root, config, stop

    def run_once(self):
        if self.stop.is_set():
            return False
        task = queue.claim(self.db, self.config)
        if task is None:
            return False
        if task['status'] == 'failed':
            LOG.info('PPTX %s attempt %s failed RETRY_EXHAUSTED', *queue.identity(task))
            return True
        try:
            self.process(task)
        except psycopg.Error:
            # COMMIT can succeed even when its reply is lost. Read authoritative
            # state once; an unfinished attempt is recovered via its lease.
            with self.db.transaction(snapshot=True) as conn:
                current = conn.execute('SELECT status,attempt FROM ppt_import WHERE id=%s',
                                       (task['id'],)).fetchone()
            LOG.warning('PPTX %s outcome after database error: %s', task['id'], current)
        return True

    def process(self, task):
        config = self.config

        def renew():
            return queue.renew(self.db, task, config)

        try:
            if task['deck_id'] is None:
                raise Rejected('INVALID_RESERVATION')
            data = verified_bytes(self.root, task, config.limits.input_bytes)
            if not renew():
                return
            parsed = isolated_parse(data, config, renew, self.stop, self.root)
            if self.stop.is_set():
                raise InterruptedError
            if queue.publish(self.db, task, parsed, config.limits):
                LOG.info('PPTX %s attempt %s ready pages=%s', *queue.identity(task), len(parsed))
        except LeaseLost:
            return
        except Rejected as exc:
            if queue.retry_or_fail(self.db, task, str(exc), config):
                LOG.info('PPTX %s attempt %s failed %s', *queue.identity(task), str(exc))
        except OSError:
            if queue.retry_or_fail(self.db, task, 'RETRY_EXHAUSTED', config, retry=True):
                LOG.info('PPTX %s attempt %s handled temporary worker failure', *queue.identity(task))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--enable', action='store_true', help='Explicitly enable local PPTX processing')
    parser.add_argument('--once', action='store_true', help='Process at most one due task and exit')
    args = parser.parse_args()
    if not args.enable:
        parser.error('PPTX worker requires --enable')
    try:
        settings = Settings.from_env()
        root = storage_root(settings)
        config = WorkerConfig.from_env()
        db = Database(settings.database_url)
        if not db.ready():
            raise ValueError('Migration required')
    except (ValueError, OSError, psycopg.Error):
        parser.exit(1, 'PPTX worker needs a development store, valid settings and a migrated database.\n')

    logging.basicConfig(level=logging.INFO)
    stop = Event()
    for signum in (signal.SIGINT, signal.SIGTERM, getattr(signal, 'SIGBREAK', signal.SIGINT)):
        signal.signal(signum, lambda *_: stop.set())
    worker = Worker(db, root, config, stop)
    while not stop.is_set():
        try:
            active = worker.run_once()
        except psycopg.Error:
            if args.once:
                parser.exit(1, 'PPTX worker database operation failed.\n')
            LOG.warning('PPTX worker database unavailable')
            active = False
        if args.once:
            return
        if not active:
            stop.wait(config.poll_seconds)


if __name__ == '__main__':
    main()
