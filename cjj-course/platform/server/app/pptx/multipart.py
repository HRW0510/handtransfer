"""Bounded reader for the Upload contract's single multipart file."""
import re
import unicodedata

from anyio import fail_after
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from app.core.errors import Fault

PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
BINARY = 'application/octet-stream'
BLOCK = 64 * 1024
TOKEN = r"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
PARAMETER = re.compile(r'\s*;\s*(' + TOKEN + r')\s*=\s*(' + TOKEN + r'|"(?:[^"\\]|\\.)*")')
BOUNDARY = re.compile(r"[0-9A-Za-z'()+_,./:=? -]{0,69}[0-9A-Za-z'()+_,./:=?-]")
HEADER = re.compile(TOKEN)


def header_value(value):
    if any(ord(char) < 32 and char != '\t' or ord(char) == 127 for char in value):
        raise Fault(400, 'BAD_REQUEST')
    value = value.strip(' \t')
    kind = value.split(';', 1)[0].rstrip(' \t').lower()
    offset = len(value.split(';', 1)[0].rstrip(' \t'))
    params = {}
    while offset < len(value):
        match = PARAMETER.match(value, offset)
        if not match:
            raise Fault(400, 'BAD_REQUEST')
        name, raw = match.groups()
        name = name.lower()
        if name in params:
            raise Fault(400, 'BAD_REQUEST')
        params[name] = re.sub(r'\\(.)', r'\1', raw[1:-1]) if raw.startswith('"') else raw
        offset = match.end()
    return kind, params


def request_headers(request, settings):
    for name in ('if-match', 'idempotency-key', 'x-csrf-token', 'content-type',
                 'content-length', 'content-encoding'):
        if len(request.headers.getlist(name)) > 1:
            raise Fault(400, 'BAD_REQUEST')
    if request.headers.get('content-encoding', 'identity').lower() != 'identity':
        raise Fault(415, 'UNSUPPORTED_MEDIA')
    length = request.headers.get('content-length')
    if length is not None:
        if not re.fullmatch(r'[0-9]{1,20}', length):
            raise Fault(400, 'BAD_REQUEST')
        length = int(length)
        if length > settings.pptx_max_body_bytes:
            raise Fault(413, 'FILE_TOO_LARGE')
    kind, params = header_value(request.headers.get('content-type', ''))
    if kind != 'multipart/form-data':
        raise Fault(415, 'UNSUPPORTED_MEDIA')
    boundary = params.get('boundary', '')
    if not BOUNDARY.fullmatch(boundary):
        raise Fault(400, 'BAD_REQUEST')
    return boundary.encode('ascii'), length


def file_headers(block):
    headers = {}
    try:
        for line in block.decode('utf-8').split('\r\n'):
            name, value = line.split(':', 1)
            if not HEADER.fullmatch(name) or name.lower() in headers:
                raise ValueError
            headers[name.lower()] = header_value(value)
    except ValueError:
        raise Fault(400, 'BAD_REQUEST') from None
    if 'content-transfer-encoding' in headers:
        raise Fault(400, 'BAD_REQUEST')
    kind, params = headers.get('content-disposition', ('', {}))
    if kind != 'form-data' or params.get('name') != 'file' or set(params) != {'name', 'filename'}:
        raise Fault(422, 'VALIDATION_ERROR')
    filename = unicodedata.normalize('NFC', params['filename'].strip())
    if (not filename or len(filename.encode('utf-8')) > 255 or
            any(char in '/\\' or unicodedata.category(char).startswith('C') for char in filename)):
        raise Fault(422, 'VALIDATION_ERROR')
    media_type, _ = headers.get('content-type', (BINARY, {}))
    if not filename.lower().endswith('.pptx') or media_type not in (PPTX, BINARY):
        raise Fault(415, 'UNSUPPORTED_MEDIA')
    return filename, media_type


class Multipart:
    def __init__(self, request, boundary, length, settings):
        self.request, self.length, self.settings = request, length, settings
        self.opening = b'--' + boundary
        self.delimiter = re.compile(rb'\r\n' + re.escape(self.opening) + rb'(--)?\r\n')
        self.keep = len(self.opening) + 5
        self.pending = b''
        self.total = 0

    async def blocks(self):
        async for chunk in self.request.stream():
            self.total += len(chunk)
            if self.total > self.settings.pptx_max_body_bytes:
                raise Fault(413, 'FILE_TOO_LARGE')
            if self.length is not None and self.total > self.length:
                raise Fault(400, 'BAD_REQUEST')
            for start in range(0, len(chunk), BLOCK):
                yield chunk[start:start + BLOCK]
        if self.length is not None and self.total != self.length:
            raise Fault(400, 'BAD_REQUEST')

    async def receive(self, stage):
        head, closed = None, False
        try:
            with fail_after(self.settings.pptx_receive_seconds):
                async for block in self.blocks():
                    if closed:
                        raise Fault(400, 'BAD_REQUEST')
                    self.pending += block
                    if head is None:
                        head = self.read_head()
                        if head is None:
                            continue
                    match = self.delimiter.search(self.pending)
                    if match:
                        if match[1] is None:
                            raise Fault(422, 'VALIDATION_ERROR')
                        if match.end() != len(self.pending):
                            raise Fault(400, 'BAD_REQUEST')
                        await run_in_threadpool(stage.write, self.pending[:match.start()])
                        closed = True
                    elif len(self.pending) > self.keep:
                        await run_in_threadpool(stage.write, self.pending[:-self.keep])
                        self.pending = self.pending[-self.keep:]
                if not closed:
                    # The final CRLF after a closing delimiter is optional.
                    ending = b'\r\n' + self.opening + b'--'
                    if head is None and self.pending == self.opening + b'--':
                        raise Fault(422, 'VALIDATION_ERROR')
                    if head is None or not self.pending.endswith(ending):
                        raise Fault(400, 'BAD_REQUEST')
                    await run_in_threadpool(stage.write, self.pending[:-len(ending)])
                return await run_in_threadpool(stage.finish, *head)
        except (ClientDisconnect, TimeoutError):
            raise Fault(400, 'BAD_REQUEST') from None

    def read_head(self):
        line, separator, rest = self.pending.partition(b'\r\n')
        if not separator:
            if len(line) > len(self.opening) + 3:
                raise Fault(400, 'BAD_REQUEST')
            return None
        if line == self.opening + b'--' or self.settings.pptx_max_parts == 0:
            raise Fault(422, 'VALIDATION_ERROR')
        if line != self.opening:
            raise Fault(400, 'BAD_REQUEST')
        headers, separator, body = rest.partition(b'\r\n\r\n')
        limit = self.settings.pptx_max_part_header_bytes
        if len(headers) > limit + (0 if separator else 3):
            raise Fault(413, 'FILE_TOO_LARGE')
        if not separator:
            return None
        self.pending = body
        return file_headers(headers)
