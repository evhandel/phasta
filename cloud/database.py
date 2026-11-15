from pathlib import Path

import psycopg
from psycopg.rows import dict_row


def connect(url):
    return psycopg.connect(url, row_factory=dict_row, connect_timeout=8)


def migrate(url):
    with connect(url) as db:
        db.execute("SELECT pg_advisory_xact_lock(706384927610)")
        db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
        for file in sorted((Path(__file__).parent / 'migrations').glob('*.sql')):
            if db.execute("SELECT 1 FROM schema_migrations WHERE version=%s", (file.stem,)).fetchone():
                continue
            db.execute(file.read_text())
            db.execute("INSERT INTO schema_migrations(version) VALUES (%s)", (file.stem,))
