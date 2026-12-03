from contextlib import contextmanager
import psycopg
from psycopg.rows import dict_row


class Database:
    def __init__(self, dsn):
        self.dsn = dsn

    @contextmanager
    def transaction(self, *, snapshot=False):
        if not self.dsn:
            raise psycopg.OperationalError('Database not configured')
        with psycopg.connect(self.dsn, connect_timeout=2, row_factory=dict_row) as conn:
            with conn.transaction():
                if snapshot:
                    conn.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
                conn.execute('SET LOCAL search_path = classroom_v1, pg_catalog')
                conn.execute("SET LOCAL statement_timeout = '10s'")
                conn.execute("SET LOCAL lock_timeout = '5s'")
                yield conn

    def ready(self):
        with self.transaction(snapshot=True) as conn:
            row = conn.execute('SELECT version_num FROM public.alembic_version').fetchone()
            return bool(row and row['version_num'] == '050e_001' and
                        conn.execute("SELECT to_regclass('classroom_v1.outbox') AS t").fetchone()['t'])
