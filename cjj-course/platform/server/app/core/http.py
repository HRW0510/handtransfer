"""Request parsing shared by content writes and PPTX imports."""
import base64
import binascii
import json
import re

from .errors import Fault


IF_MATCH = re.compile(r'^"([0-9]+)"$')
INTEGER = re.compile(r'^[0-9]+$')
MAX_SAFE_INTEGER = 9007199254740991


def query(request, allowed):
    values = request.query_params
    if any(key not in allowed or len(values.getlist(key)) != 1 for key in values.keys()):
        raise Fault(400, 'BAD_REQUEST')
    return values


def integer_query(values, name, default=None, maximum=None):
    raw = values.get(name)
    if raw is None:
        return default
    if not INTEGER.fullmatch(raw):
        raise Fault(400, 'BAD_REQUEST')
    try:
        value = int(raw)
    except ValueError:
        raise Fault(400, 'BAD_REQUEST')
    if value < 1 or (maximum is not None and value > maximum):
        raise Fault(400, 'BAD_REQUEST')
    return value


def encode_cursor(kind, filter_id, after):
    raw = json.dumps({'v': 1, 'kind': kind, 'filter': filter_id, 'after': after},
                     ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip('=')


def decode_cursor(raw, kind, filter_id):
    if not raw:
        raise Fault(400, 'BAD_REQUEST')
    try:
        padding = '=' * (-len(raw) % 4)
        decoded = base64.b64decode(raw + padding, altchars=b'-_', validate=True)
        value = json.loads(decoded)
    except (ValueError, UnicodeDecodeError, binascii.Error, json.JSONDecodeError):
        raise Fault(400, 'BAD_REQUEST')
    if (not isinstance(value, dict) or set(value) != {'v', 'kind', 'filter', 'after'} or
            value['v'] != 1 or type(value['v']) is not int or
            value['kind'] != kind or value['filter'] != filter_id or
            not isinstance(value['after'], str) or not value['after']):
        raise Fault(400, 'BAD_REQUEST')
    return value['after']


def write_headers(request):
    if not request.headers.get('x-csrf-token'):
        raise Fault(403, 'CSRF_FAILED')
    raw = request.headers.get('if-match')
    key = request.headers.get('idempotency-key')
    if raw is None or key is None:
        raise Fault(428, 'PRECONDITION_REQUIRED')
    match = IF_MATCH.fullmatch(raw)
    if not match or not key:
        raise Fault(400, 'BAD_REQUEST')
    try:
        expected = int(match.group(1))
    except ValueError:
        raise Fault(400, 'BAD_REQUEST')
    return raw, expected, key


def lock_version(row, expected):
    if row['version'] != expected:
        raise Fault(409, 'VERSION_CONFLICT', {'current_version': row['version']})
    if row['version'] >= MAX_SAFE_INTEGER:
        raise Fault(409, 'INVALID_STATE')
