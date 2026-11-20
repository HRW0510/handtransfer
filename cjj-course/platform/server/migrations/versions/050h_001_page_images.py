"""Persist immutable page image publications alongside the frozen deck."""
import os

from alembic import op

revision = '050h_001'
down_revision = '050e_001'
branch_labels = None
depends_on = None


def upgrade():
    op.execute('''CREATE TABLE classroom_v1.ppt_image_publication (
        lesson_id text NOT NULL, deck_id text NOT NULL, deck_version bigint NOT NULL,
        manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
        PRIMARY KEY (lesson_id, deck_id, deck_version),
        FOREIGN KEY (lesson_id, deck_id, deck_version)
            REFERENCES classroom_v1.deck_version (lesson_id, deck_id, deck_version)
    )''')
    op.execute('''CREATE TABLE classroom_v1.ppt_page_image (
        lesson_id text NOT NULL, deck_id text NOT NULL, deck_version bigint NOT NULL,
        page_id text NOT NULL,
        png bytea NOT NULL CHECK (octet_length(png) BETWEEN 1 AND 8388608),
        PRIMARY KEY (lesson_id, deck_id, deck_version, page_id),
        FOREIGN KEY (lesson_id, deck_id, deck_version, page_id)
            REFERENCES classroom_v1.ppt_page (lesson_id, deck_id, deck_version, id),
        FOREIGN KEY (lesson_id, deck_id, deck_version)
            REFERENCES classroom_v1.ppt_image_publication (lesson_id, deck_id, deck_version)
    )''')
    for table in ('ppt_image_publication', 'ppt_page_image'):
        op.execute(f'''CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON classroom_v1.{table}
            FOR EACH ROW EXECUTE FUNCTION classroom_v1.reject_history_mutation()''')


def downgrade():
    name = op.get_bind().exec_driver_sql('SELECT current_database()').scalar()
    if os.getenv('CLASSROOM_DISPOSABLE_ROLLBACK') != name or not name.startswith('c010c_'):
        raise RuntimeError('Rollback permitted only for explicitly marked 010C disposable databases')
    op.execute('DROP TABLE classroom_v1.ppt_page_image')
    op.execute('DROP TABLE classroom_v1.ppt_image_publication')
