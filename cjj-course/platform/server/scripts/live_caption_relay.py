"""Send confirmed UTF-8 JSONL captions to one development classroom."""

import argparse
import http.client
import json
import sys
import time
from urllib.parse import urlsplit
from uuid import UUID, uuid4


MAX_ATTEMPTS = 3
RETRYABLE = {408, 429, 500, 502, 503, 504}


def local_origin(value):
    try:
        url = urlsplit(value)
        if (url.scheme != 'http' or url.hostname not in ('127.0.0.1', 'localhost', '::1')
                or url.username is not None or url.password is not None
                or url.path not in ('', '/') or url.query or url.fragment):
            raise ValueError
        port = url.port if url.port is not None else 80
        if not port:
            raise ValueError
    except ValueError:
        raise argparse.ArgumentTypeError('expected a loopback HTTP origin, e.g. http://127.0.0.1:8010')
    return url.hostname, port


def log(message):
    print(message, file=sys.stderr, flush=True)


def deliver(origin, classroom, event_id, text):
    path = f'/api/classroom/v1/internal/classrooms/{classroom}/captions'
    body = json.dumps({'event_id': event_id, 'text': text}, ensure_ascii=False).encode('utf-8')
    headers = {'Content-Type': 'application/json', 'X-Development-User': 'teacher-010c',
               'X-CSRF-Token': 'development-placeholder'}
    for attempt in range(1, MAX_ATTEMPTS + 1):
        connection = http.client.HTTPConnection(*origin, timeout=5)
        try:
            connection.request('POST', path, body=body, headers=headers)
            response = connection.getresponse()
            payload = response.read()
            status = response.status
            if status == 201:
                replay = response.getheader('Idempotency-Replayed', 'false')
                log(f'accepted event_id={event_id} replayed={replay}')
                return True
            try:
                code = json.loads(payload)['error']['code']
            except (ValueError, KeyError, TypeError):
                code = 'UNKNOWN_ERROR'
            reason = f'HTTP {status} {code}'
            if status not in RETRYABLE:
                guidance = {
                    401: 'development authentication failed',
                    403: 'teaching permission or development CSRF check failed',
                    404: 'classroom unavailable or development caption endpoint disabled',
                }.get(status, 'request rejected')
                if status == 409 and code == 'INVALID_STATE':
                    guidance = 'classroom is not live (not started or already ended)'
                log(f'stopped event_id={event_id}: {reason}; {guidance}')
                return False
        except (OSError, http.client.HTTPException) as error:
            reason = type(error).__name__
        finally:
            connection.close()
        if attempt < MAX_ATTEMPTS:
            log(f'retrying event_id={event_id} attempt={attempt + 1}: {reason}')
            time.sleep(0.25 * 2 ** (attempt - 1))
    log(f'stopped event_id={event_id}: retry limit reached ({reason}); delivery may be unconfirmed')
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', required=True, type=local_origin)
    parser.add_argument('--classroom', required=True, type=UUID)
    args = parser.parse_args()
    try:
        for number, raw in enumerate(sys.stdin.buffer, 1):
            try:
                item = json.loads(raw.decode('utf-8-sig' if number == 1 else 'utf-8'))
                if not isinstance(item, dict) or set(item) != {'text'} or not isinstance(item['text'], str):
                    raise ValueError
                text = item['text']
                text.encode('utf-8')
                if '\x00' in text:
                    raise ValueError
            except ValueError:
                log(f'stopped at input line {number}: expected UTF-8 JSONL with a text string')
                return 1
            if text.strip() and not deliver(args.base_url, args.classroom, str(uuid4()), text):
                return 1
    except KeyboardInterrupt:
        log('stopped by Ctrl+C')
        return 130
    return 0


if __name__ == '__main__':
    sys.exit(main())
