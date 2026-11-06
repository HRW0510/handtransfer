"""Deployment seed and runtime permissions on the existing owned PostgreSQL harness."""
import secrets
from uuid import UUID

import pytest
from psycopg.conninfo import make_conninfo

from app.classroom import service
from app.core.db import Database
from scripts import docker_demo


def test_atomic_seed_rerun_preserves_classroom_and_runtime_permissions(db, monkeypatch):
    password = secrets.token_hex(32)
    with db.admin.transaction() as conn:
        docker_demo.provision(conn, password)

    original_freeze = docker_demo.freeze_demo_classroom
    with monkeypatch.context() as patch:
        def fail_after_freeze(conn, ids):
            original_freeze(conn, ids)
            raise RuntimeError('test interrupted initialization')

        patch.setattr(docker_demo, 'freeze_demo_classroom', fail_after_freeze)
        with pytest.raises(RuntimeError, match='interrupted'):
            with db.admin.transaction() as conn:
                docker_demo.seed_once(conn)

    with db.admin.transaction() as conn:
        assert conn.execute('SELECT count(*) AS n FROM course').fetchone()['n'] == 0
        cid = docker_demo.seed_once(conn)
        assert str(UUID(cid)) == cid

    runtime = Database(make_conninfo(host='127.0.0.1', port=db.cluster.port, dbname=db.name,
                                    user=docker_demo.RUNTIME, password=password))
    assert runtime.ready()
    with runtime.transaction() as conn:
        assert not conn.execute("SELECT has_schema_privilege('classroom_v1', 'CREATE') AS allowed").fetchone()['allowed']
        assert not conn.execute("SELECT has_table_privilege('classroom_v1.term_pack', 'UPDATE') AS allowed").fetchone()['allowed']
        assert not conn.execute("SELECT has_table_privilege('public.classroom_demo_seed', 'UPDATE') AS allowed").fetchone()['allowed']
        service.control(conn, cid, 'start', {}, 0)

    with db.admin.transaction() as conn:
        docker_demo.provision(conn, password)
        assert docker_demo.seed_once(conn) == cid
        assert conn.execute('SELECT count(*) AS n FROM classroom').fetchone()['n'] == 1
        assert conn.execute('SELECT count(*) AS n FROM course').fetchone()['n'] == 1
        snapshot = service.snapshot(conn, service.room(conn, cid))
        assert snapshot['version'] == snapshot['last_seq'] == 1
        assert snapshot['status'] == 'live'
        assert snapshot['current_ppt_page_id'] == 'demo045-page1'
