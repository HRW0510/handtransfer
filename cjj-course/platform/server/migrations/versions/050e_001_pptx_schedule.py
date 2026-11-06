"""Schedule and fence PPTX imports while preserving baseline data."""
import os
from alembic import op

revision = '050e_001'
down_revision = '010c_001'
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    # Prevent a writer from introducing bad history between preflight and DDL.
    op.execute('LOCK TABLE classroom_v1.ppt_import IN ACCESS EXCLUSIVE MODE')
    if conn.exec_driver_sql('SELECT 1 FROM classroom_v1.ppt_import WHERE attempt<0 LIMIT 1').first():
        raise RuntimeError('PPTX migration requires owner repair of negative attempts')
    if conn.exec_driver_sql('''SELECT 1 FROM classroom_v1.ppt_import WHERE deck_id IS NOT NULL
        GROUP BY lesson_id,deck_id,deck_version HAVING count(*)>1 LIMIT 1''').first():
        raise RuntimeError('PPTX migration requires owner repair of duplicate deck reservations')
    op.execute('''ALTER TABLE classroom_v1.ppt_import ADD COLUMN available_at timestamptz NOT NULL DEFAULT now(),
        ADD CONSTRAINT ppt_import_attempt_nonnegative CHECK (attempt>=0)''')
    op.execute('DROP INDEX classroom_v1.imports_pending')
    op.execute('''CREATE INDEX imports_queued ON classroom_v1.ppt_import(available_at,id)
        WHERE status='queued' ''')
    op.execute('''CREATE INDEX imports_processing ON classroom_v1.ppt_import(lease_until NULLS FIRST,id)
        WHERE status='processing' ''')
    op.execute('''CREATE UNIQUE INDEX imports_deck_reservation
        ON classroom_v1.ppt_import(lesson_id,deck_id,deck_version) WHERE deck_id IS NOT NULL''')


def downgrade():
    name = op.get_bind().exec_driver_sql('SELECT current_database()').scalar()
    if os.getenv('CLASSROOM_DISPOSABLE_ROLLBACK') != name or not name.startswith('c010c_'):
        raise RuntimeError('Rollback permitted only for explicitly marked 010C disposable databases')
    for index in ('imports_queued', 'imports_processing', 'imports_deck_reservation'):
        op.execute('DROP INDEX classroom_v1.' + index)
    op.execute('''ALTER TABLE classroom_v1.ppt_import DROP COLUMN available_at,
        DROP CONSTRAINT ppt_import_attempt_nonnegative''')
    op.execute('''CREATE INDEX imports_pending ON classroom_v1.ppt_import(status,lease_until)
        WHERE status IN ('queued','processing')''')
