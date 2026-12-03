import os
from alembic import context
from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

url = os.environ.get('CLASSROOM_MIGRATION_URL')
if not url:
    raise RuntimeError('CLASSROOM_MIGRATION_URL required; never defaults to a user database')
engine = create_engine(url, poolclass=NullPool, hide_parameters=True)
with engine.connect() as connection:
    context.configure(connection=connection, target_metadata=None, transactional_ddl=True)
    with context.begin_transaction():
        context.run_migrations()
