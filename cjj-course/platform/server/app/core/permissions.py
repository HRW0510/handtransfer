from psycopg import sql

HISTORY_TABLES = ('media_resource','ppt_page','page_region','ppt_image_publication','ppt_page_image','term_version','term_source',
    'term_review_audit','quiz_version','quiz_page','term_pack','term_pack_entry',
    'caption_revision','sign_result','feedback_audit','classroom_event')


def grant_runtime(conn, role):
    """Run as migration owner after upgrade; role must be a separate login.

    PUBLIC schema CREATE revocation is database-wide; deployment must review
    this policy before provisioning. The harness only calls this on its own DB.
    """
    row = conn.execute('SELECT rolsuper,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=%s', (role,)).fetchone()
    if not row or any(row.values()):
        raise ValueError('Runtime role must exist and be unprivileged')
    if conn.execute('SELECT current_user AS u').fetchone()['u'] == role:
        raise ValueError('Migration and runtime roles must differ')
    ident = sql.Identifier(role)
    conn.execute('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
    conn.execute(sql.SQL('GRANT USAGE ON SCHEMA classroom_v1 TO {}').format(ident))
    conn.execute(sql.SQL('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA classroom_v1 TO {}').format(ident))
    conn.execute(sql.SQL('GRANT SELECT ON public.alembic_version TO {}').format(ident))
    for table in HISTORY_TABLES:
        conn.execute(sql.SQL('REVOKE UPDATE,DELETE,TRUNCATE ON classroom_v1.{} FROM {}').format(sql.Identifier(table),ident))
