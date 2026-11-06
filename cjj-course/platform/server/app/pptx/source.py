"""Verified snapshots of 050D private source objects."""
from contextlib import contextmanager
import hashlib
import os
import re
import stat

from .parser import Rejected, require


@contextmanager
def open_object(root, name):
    if os.name == 'nt':
        import ctypes
        import msvcrt
        from ctypes import wintypes

        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        create = kernel.CreateFileW
        create.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                           wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
        create.restype = wintypes.HANDLE
        close = kernel.CloseHandle
        close.argtypes = (wintypes.HANDLE,)
        final_path = kernel.GetFinalPathNameByHandleW
        final_path.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD)
        final_path.restype = wintypes.DWORD
        # Read-only sharing excludes replacement and in-place writes while open.
        # Open the reparse point itself so it cannot redirect the final component.
        path = str(root / name)
        handle = create(path, 0x80000000, 1, None, 3, 0x00200000, None)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            buf = ctypes.create_unicode_buffer(32768)
            length = final_path(handle, buf, len(buf), 0)
            require(0 < length < len(buf) and
                    os.path.normcase(buf.value) == os.path.normcase('\\\\?\\' + path),
                    'SOURCE_INTEGRITY_FAILED')
            fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
        except BaseException:
            close(handle)
            raise
    else:
        # Anchor every component to an already-open directory descriptor.
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        directory = os.open(root.anchor, flags)
        try:
            for part in root.parts[1:]:
                child = os.open(part, flags, dir_fd=directory)
                os.close(directory)
                directory = child
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
    with os.fdopen(fd, 'rb') as handle:
        yield handle


def valid_object(info, size):
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size == size and
            not getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def verified_bytes(root, task, maximum):
    key, size = task['object_key'], task['size_bytes']
    require(re.fullmatch(re.escape(task['storage_scope']) + r'[0-9a-f]{32}\.pptx', key),
            'SOURCE_INTEGRITY_FAILED')
    require(0 < size <= maximum, 'INPUT_LIMIT')
    path = root / key
    try:
        before = path.lstat()
        require(valid_object(before, size), 'SOURCE_INTEGRITY_FAILED')
        with open_object(root, key) as handle:
            opened = os.fstat(handle.fileno())
            require(valid_object(opened, size) and os.path.samestat(before, opened),
                    'SOURCE_INTEGRITY_FAILED')
            data = handle.read(size + 1)
            after = path.lstat()
            require(valid_object(after, size) and os.path.samestat(opened, after),
                    'SOURCE_INTEGRITY_FAILED')
    except FileNotFoundError as exc:
        raise Rejected('SOURCE_INTEGRITY_FAILED') from exc
    require(len(data) == size and hashlib.sha256(data).hexdigest() == task['sha256'],
            'SOURCE_INTEGRITY_FAILED')
    return data
