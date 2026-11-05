"""Private same-directory staging and source files for isolated development."""
import errno
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import stat
import time
from uuid import uuid4

from app.core.errors import Fault


LOG = logging.getLogger(__name__)
ZIP_SIGNATURE = b'PK\x03\x04'


def storage_root(settings):
    path = Path(settings.pptx_storage_root)
    try:
        resolved = path.resolve(strict=True)
    except RuntimeError as exc:
        raise OSError('Invalid PPTX storage directory') from exc
    if (settings.environment != 'development' or not path.is_absolute() or
            path == path.parent or str(path).startswith(('\\\\', '//')) or
            path != resolved or not path.is_dir()):
        raise OSError('Invalid PPTX storage directory')
    return path


def storage_scope(conn):
    database = conn.execute('''SELECT datname, oid, host(inet_server_addr()) AS address,
        inet_server_port() AS port FROM pg_database WHERE datname=current_database()''').fetchone()
    # For Unix sockets distinguish different local clusters using the socket directory.
    if database['address'] is None:
        database['address'], database['port'] = conn.info.host, conn.info.port
    digest = hashlib.sha256(json.dumps(database, sort_keys=True).encode()).hexdigest()
    return '050d-' + digest[:32] + '-'


def key_lock(conn, stem, *, try_only=False):
    key = int.from_bytes(hashlib.sha256(stem.encode()).digest()[:8], 'big', signed=True)
    if try_only:
        return conn.execute('SELECT pg_try_advisory_xact_lock(%s) AS acquired', (key,)).fetchone()['acquired']
    conn.execute('SELECT pg_advisory_xact_lock(%s)', (key,))


def activity_lock(handle):
    """Hold a nonblocking exclusive lock until the staging handle closes."""
    if os.name == 'nt':
        import msvcrt
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)


def durable_move(source, destination):
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        move = ctypes.WinDLL('kernel32', use_last_error=True).MoveFileExW
        move.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD)
        move.restype = wintypes.BOOL
        if not move(str(source), str(destination), 8):  # MOVEFILE_WRITE_THROUGH
            raise ctypes.WinError(ctypes.get_last_error())
    else:
        source.rename(destination)


def sync_directory(path):
    if os.name != 'nt':
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def discard(path):
    try:
        path.unlink(missing_ok=True)
    except OSError:
        LOG.warning('Could not remove PPTX storage residue')


class Stage:
    def __init__(self, root, scope, max_bytes, conn):
        self.stem = scope + uuid4().hex
        self.path = root / (self.stem + '.part')
        self.object_path = root / (self.stem + '.pptx')
        self.max_bytes = max_bytes
        self.size = 0
        self.digest = hashlib.sha256()
        self.signature = b''
        self.moved = False
        # Protect the gap between creating the name and locking the handle.
        key_lock(conn, self.stem)
        # Preserve the original upload bytes, with an exclusive private create.
        self.handle = open(self.path, 'xb', buffering=0,
                           opener=lambda path, flags: os.open(path, flags, 0o600))
        try:
            activity_lock(self.handle)
            if not os.path.samestat(self.path.stat(), os.fstat(self.handle.fileno())):
                raise OSError('PPTX staging entry changed')
        except BaseException:
            self.close()
            raise

    def write(self, block):
        self.size += len(block)
        if self.size > self.max_bytes:
            raise Fault(413, 'FILE_TOO_LARGE')
        self.digest.update(block)
        if len(self.signature) < len(ZIP_SIGNATURE):
            self.signature = (self.signature + block[:len(ZIP_SIGNATURE)])[:len(ZIP_SIGNATURE)]
        if self.handle.write(block) != len(block):
            raise OSError('Short PPTX staging write')

    def finish(self, filename, media_type):
        if not self.size:
            raise Fault(422, 'VALIDATION_ERROR')
        if self.signature != ZIP_SIGNATURE:
            raise Fault(415, 'UNSUPPORTED_MEDIA')
        os.fsync(self.handle.fileno())
        return {'filename': filename, 'media_type': media_type, 'size_bytes': self.size,
                'sha256': self.digest.hexdigest()}

    def promote(self, conn):
        key_lock(conn, self.stem)
        if os.path.lexists(self.object_path):
            raise OSError('PPTX object key already exists')
        # Windows requires the staging handle closed before renaming. The
        # transaction lock now protects both names until commit or rollback.
        self.handle.close()
        durable_move(self.path, self.object_path)
        self.moved = True
        sync_directory(self.object_path.parent)
        with self.object_path.open('rb') as source:
            if os.fstat(source.fileno()).st_size != self.size:
                raise OSError('PPTX object size differs from staged size')
        return self.object_path.name

    def close(self):
        try:
            self.handle.close()
        finally:
            discard(self.path)


def old_service_file(path, cutoff):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_mtime <= cutoff
            and not getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def active_stage(path):
    try:
        with path.open('r+b', buffering=0) as handle:
            activity_lock(handle)
    except FileNotFoundError:
        return True
    except OSError as exc:
        if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
            return True
        raise
    return False


def collect_orphans(db, settings, *, root, grace_seconds):
    configured = storage_root(settings)
    if Path(root) != configured or type(grace_seconds) is not int or grace_seconds < 1:
        raise ValueError('Use the exact configured storage root and a positive grace period')
    with db.transaction() as conn:
        scope = storage_scope(conn)
    pattern = re.compile(re.escape(scope) + r'[0-9a-f]{32}\.(part|pptx)')
    cutoff = time.time() - grace_seconds
    removed = {'part': 0, 'pptx': 0}
    for path in configured.iterdir():
        match = pattern.fullmatch(path.name)
        if not match or not old_service_file(path, cutoff):
            continue
        with db.transaction() as conn:
            if (storage_scope(conn) != scope or not key_lock(conn, path.stem, try_only=True)
                    or not old_service_file(path, cutoff)):
                continue
            referenced = conn.execute('SELECT 1 FROM file_metadata WHERE object_key=%s',
                                      (path.stem + '.pptx',)).fetchone()
            if referenced or (match[1] == 'part' and active_stage(path)):
                continue
            try:
                path.unlink()
            except FileNotFoundError:
                continue
            removed[match[1]] += 1
    return removed
