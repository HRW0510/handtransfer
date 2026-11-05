"""Database-clock scheduling and fenced publication for PPTX imports."""
from decimal import Decimal
import json
from uuid import uuid4

from app.classroom.contracts import validate
from app.core.errors import Fault

from .isolation import LeaseLost
from .parser import GRID, Rejected, require
from .storage import storage_scope


FENCE = "id=%s AND status='processing' AND attempt=%s AND lease_until>clock_timestamp()"


def identity(task):
    return task['id'], task['attempt']


def reservation(conn, task):
    return conn.execute('''SELECT * FROM deck_version WHERE lesson_id=%s AND deck_id=%s
        AND deck_version=%s FOR UPDATE''',
        (task['lesson_id'], task['deck_id'], task['deck_version'])).fetchone()


def valid_deck(deck, task):
    return deck and deck['status'] == 'processing' and deck['source_file_id'] == task['file_id']


def set_deck(conn, deck, status):
    conn.execute('''UPDATE deck_version SET status=%s WHERE lesson_id=%s AND deck_id=%s
        AND deck_version=%s''', (status, deck['lesson_id'], deck['deck_id'], deck['deck_version']))


def claim(db, config):
    with db.transaction() as conn:
        task = conn.execute('''SELECT * FROM ppt_import
            WHERE (status='queued' AND available_at<=statement_timestamp())
            OR (status='processing' AND (lease_until IS NULL OR lease_until<=statement_timestamp()))
            ORDER BY CASE WHEN status='queued' THEN available_at ELSE lease_until END NULLS FIRST,id
            LIMIT 1 FOR UPDATE SKIP LOCKED''').fetchone()
        if task is None:
            return None
        if task['attempt'] >= config.max_attempts:
            deck = reservation(conn, task)
            conn.execute('''UPDATE ppt_import SET status='failed', error_code='RETRY_EXHAUSTED',
                lease_until=NULL, version=version+1, updated_at=clock_timestamp() WHERE id=%s''',
                (task['id'],))
            if valid_deck(deck, task):
                set_deck(conn, deck, 'failed')
            return dict(task, status='failed')
        claimed = conn.execute('''UPDATE ppt_import SET status='processing', error_code=NULL,
            attempt=attempt+1, lease_until=clock_timestamp()+make_interval(secs=>%s),
            version=version+1, updated_at=clock_timestamp() WHERE id=%s RETURNING *''',
            (config.lease_seconds, task['id'])).fetchone()
        source = conn.execute('''SELECT object_key,size_bytes,sha256 FROM file_metadata
            WHERE lesson_id=%s AND id=%s''', (task['lesson_id'], task['file_id'])).fetchone()
        return dict(claimed, **source, storage_scope=storage_scope(conn))


def renew(db, task, config):
    with db.transaction() as conn:
        # A row locked by another transaction can outlive this lease while
        # UPDATE waits. Evaluate the final clock predicate after acquiring it.
        conn.execute('SELECT id FROM ppt_import WHERE ' + FENCE + ' FOR UPDATE', identity(task))
        return conn.execute('UPDATE ppt_import SET lease_until=clock_timestamp()+make_interval(secs=>%s) WHERE '
                            + FENCE, (config.lease_seconds, *identity(task))).rowcount == 1


def retry_or_fail(db, task, code, config, *, retry=False):
    with db.transaction() as conn:
        current = conn.execute('SELECT * FROM ppt_import WHERE ' + FENCE + ' FOR UPDATE',
                               identity(task)).fetchone()
        if not current:
            return False
        deck = reservation(conn, current)
        retry = retry and valid_deck(deck, current) and task['attempt'] < config.max_attempts
        if retry:
            delay = config.backoff_seconds[min(task['attempt'] - 1, len(config.backoff_seconds) - 1)]
            changed = conn.execute('''UPDATE ppt_import SET status='queued', error_code=NULL, lease_until=NULL,
                available_at=clock_timestamp()+make_interval(secs=>%s), version=version+1,
                updated_at=clock_timestamp() WHERE ''' + FENCE, (delay, *identity(task))).rowcount
        else:
            changed = conn.execute('''UPDATE ppt_import SET status='failed', error_code=%s, lease_until=NULL,
                version=version+1, updated_at=clock_timestamp() WHERE ''' + FENCE,
                (code, *identity(task))).rowcount
            if changed and valid_deck(deck, current):
                set_deck(conn, deck, 'failed')
        return changed == 1


def prepare_pages(task, parsed, limits):
    """Build and validate the exact Page projections before acquiring write locks."""
    try:
        require(type(parsed) is list and 0 < len(parsed) <= limits.pages, 'INVALID_PARSE_RESULT')
        pages, text_bytes = [], 0
        for number, raw in enumerate(parsed, 1):
            require(set(raw) == {'page_number', 'text', 'regions'} and raw['page_number'] == number
                    and type(raw['page_number']) is int, 'INVALID_PARSE_RESULT')
            text, regions = raw['text'], raw['regions']
            require(isinstance(text, str) and '\0' not in text and type(regions) is list
                    and len(regions) <= limits.regions_per_page, 'INVALID_PARSE_RESULT')
            text_bytes += len(text.encode('utf-8'))
            require(text_bytes <= limits.text_bytes, 'TEXT_LIMIT')
            previous = ''
            cursor = 0
            normalized = []
            for region in regions:
                rid, content, box = region['id'], region['text'], region['bbox']
                require(set(region) == {'id', 'kind', 'text', 'bbox'} and region['kind'] == 'text'
                        and rid > previous and len(rid) == 7 and rid[0] == 'r'
                        and rid[1:].isascii() and rid[1:].isdigit(), 'INVALID_PARSE_RESULT')
                require(content.strip() and type(box) is list and len(box) == 4
                        and all(type(n) is int and 0 <= n <= GRID for n in box), 'INVALID_PARSE_RESULT')
                start = text.find(content, cursor)
                require(start >= 0, 'INVALID_PARSE_RESULT')
                cursor = start + len(content)
                x, y, w, h = box
                require(w > 0 and h > 0 and x+w <= GRID and y+h <= GRID, 'INVALID_PARSE_RESULT')
                normalized.append(dict(region, bbox=[Decimal(value) / GRID for value in box]))
                previous = rid
            page = dict(id=str(uuid4()), lesson_id=task['lesson_id'], deck_id=task['deck_id'],
                        deck_version=task['deck_version'], source_file_id=task['file_id'], page_number=number,
                        version=1, created_at=task['updated_at'], updated_at=task['updated_at'],
                        text=text, regions=normalized)
            pages.append(page)
        wire = [validate('Page', page) for page in pages]
        deck = validate('Deck', dict(deck_id=task['deck_id'], deck_version=task['deck_version'],
                                    items=wire, next_cursor=None))
        require(len(json.dumps(deck, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
                <= limits.output_bytes, 'OUTPUT_LIMIT')
        return pages
    except (Fault, TypeError, KeyError, AttributeError, UnicodeError) as exc:
        raise Rejected('INVALID_PARSE_RESULT') from exc


def insert_page(conn, page):
    conn.execute('''INSERT INTO ppt_page(id,lesson_id,deck_id,deck_version,page_number,text,
        source_file_id,created_at,updated_at)
        VALUES (%(id)s,%(lesson_id)s,%(deck_id)s,%(deck_version)s,%(page_number)s,%(text)s,
        %(source_file_id)s,%(created_at)s,%(updated_at)s)''', page)
    if page['regions']:
        with conn.cursor() as cur:
            cur.executemany('''INSERT INTO page_region(ppt_page_id,id,kind,text,x,y,w,h)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s)''',
                [(page['id'], r['id'], r['kind'], r['text'], *r['bbox']) for r in page['regions']])


def publish(db, task, parsed, limits):
    pages = prepare_pages(task, parsed, limits)
    try:
        with db.transaction() as conn:
            current = conn.execute('SELECT * FROM ppt_import WHERE ' + FENCE + ' FOR UPDATE',
                                   identity(task)).fetchone()
            if not current:
                return False
            deck = reservation(conn, current)
            require(valid_deck(deck, current) and all(task[k] == current[k] for k in
                    ('lesson_id', 'deck_id', 'deck_version', 'file_id')), 'INVALID_RESERVATION')
            require(not conn.execute('''SELECT 1 FROM ppt_page WHERE deck_id=%s AND deck_version=%s LIMIT 1''',
                    (deck['deck_id'], deck['deck_version'])).fetchone(), 'INVALID_RESERVATION')
            for page in pages:
                insert_page(conn, page)
            set_deck(conn, deck, 'ready')
            if conn.execute('''UPDATE ppt_import SET status='ready', error_code=NULL, lease_until=NULL,
                    version=version+1, updated_at=clock_timestamp() WHERE ''' + FENCE,
                    identity(task)).rowcount != 1:
                raise LeaseLost
        return True
    except LeaseLost:
        return False
