"""Migration-owner provisioning; never used automatically by application startup."""
import os
import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from app.core.permissions import grant_runtime


def main():
    url = os.environ['CLASSROOM_MIGRATION_URL'].replace('postgresql+psycopg://','postgresql://')
    role, password = os.environ['CLASSROOM_RUNTIME_ROLE'], os.environ['CLASSROOM_RUNTIME_PASSWORD']
    if not password:
        raise ValueError('Runtime password required')
    with psycopg.connect(url,row_factory=dict_row) as conn:
        conn.execute(sql.SQL('CREATE ROLE {} LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT').format(
            sql.Identifier(role),sql.Literal(password)))
        grant_runtime(conn,role)
    print('Separate runtime login provisioned; no credentials displayed')


if __name__ == '__main__': main()
