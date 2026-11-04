from pathlib import Path
import os
from alembic import op

revision = '010c_001'
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    ddl = (Path(__file__).parents[1] / 'sql/010c_001.sql').read_text(encoding='utf-8')
    # Execute on the migration's existing transaction; psycopg simple protocol
    # supports PL/pgSQL bodies and multiple statements without unsafe splitting.
    op.get_bind().connection.driver_connection.execute(ddl, prepare=False)


def downgrade():
    # Rollback is deliberately confined to our disposable harness database.
    conn = op.get_bind()
    name = conn.exec_driver_sql('SELECT current_database()').scalar()
    if os.getenv('CLASSROOM_DISPOSABLE_ROLLBACK') != name or not name.startswith('c010c_'):
        raise RuntimeError('Rollback permitted only for explicitly marked 010C disposable databases')
    op.execute('DROP SCHEMA classroom_v1 CASCADE')
