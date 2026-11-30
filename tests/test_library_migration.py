"""Lossless migration, WAL snapshots and failure isolation on synthetic data."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import unittest
from unittest.mock import patch

from app_core.library import Library
from app_core.jobs import Cancellation
from app_core.library_migration import digest, library_lock, migrate_library, publish_exclusive
from app_core.paths import Paths
import test_track_sectors as sector_fixtures


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.fixture = sector_fixtures.TrackSectorsTests()
        self.fixture.setUp()
        self.library = self.fixture.library
        self.source = self.fixture.paths.root
        self.target = self.source.parent / 'new-library'
        detail = self.fixture.create()
        self.fixture.save(detail)
        self.library.attributes(self.fixture.sid, {'driver_name': 'Pilot', 'notes': 'Keep my notes'})
        self.library.settings({'language': 'en', 'smoothing': 5, 'offsets': {'test': {'east': 3}}})
        self.library.recalculate_sectors(self.fixture.sid, Cancellation(), lambda *_args, **_kwargs: None)

    def tearDown(self):
        self.fixture.tearDown()

    def migrate(self):
        with library_lock(self.target):
            return migrate_library(self.source, self.target)

    def test_wal_settings_versions_originals_and_dedup_survive(self):
        self.assertTrue((self.source / 'library.sqlite-wal').exists())
        before = list(self.library.db.iterdump())
        pending = sqlite3.connect(self.source / 'community-requests.sqlite')
        pending.execute('PRAGMA journal_mode=WAL')
        pending.execute('CREATE TABLE pending(id TEXT)')
        pending.execute("INSERT INTO pending VALUES ('keep-request-id')")
        pending.commit()
        try:
            report = self.migrate()
        finally:
            pending.close()
        self.assertEqual(report['sessions'], 1)
        self.assertEqual(before, list(self.library.db.iterdump()))
        migrated = Library(Paths(self.target))
        try:
            self.assertEqual(before, list(migrated.db.iterdump()))
            self.assertEqual(migrated.settings(), self.library.settings())
            self.assertEqual(migrated.sector_binding(self.fixture.sid), self.library.sector_binding(self.fixture.sid))
            self.assertEqual(migrated.tracks(), self.library.tracks())
            from app_core.jobs import Cancellation
            _, duplicate = migrated.ingest(self.source / self.library.row(self.fixture.sid)['original'], Cancellation())
            self.assertTrue(duplicate)
        finally:
            migrated.close()
        with sqlite3.connect(self.target / 'community-requests.sqlite') as db:
            self.assertEqual(db.execute('SELECT id FROM pending').fetchone()[0], 'keep-request-id')
        db.close()
        for path in self.source.rglob('*'):
            if path.is_file() and path.relative_to(self.source).parts[0] in ('originals', 'manifests', 'derived'):
                self.assertEqual(digest(path), digest(self.target / path.relative_to(self.source)))
        with self.assertRaisesRegex(ValueError, 'уже существует'):
            self.migrate()

    def test_copy_failure_leaves_source_and_no_destination(self):
        original = self.source / self.library.row(self.fixture.sid)['original']
        checksum = digest(original)
        with patch('app_core.library_migration.shutil.copyfile', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.migrate()
        self.assertFalse(self.target.exists())
        self.assertEqual(checksum, digest(original))
        self.assertEqual(list(self.source.parent.glob('.new-library.migration-*')), [])
        self.assertEqual(self.migrate()['sessions'], 1)

    def test_closed_library_is_not_modified_even_by_sqlite_sidecars(self):
        self.library.close()
        before = {str(p.relative_to(self.source)): digest(p) for p in self.source.rglob('*') if p.is_file()}
        self.assertEqual(self.migrate()['sessions'], 1)
        after = {str(p.relative_to(self.source)): digest(p) for p in self.source.rglob('*') if p.is_file()}
        self.assertEqual(before, after)

    def test_changing_source_is_rejected(self):
        copy = shutil.copyfile
        def changing(source, target):
            result = copy(source, target)
            self.library.settings({'language': 'ru'})
            return result
        with patch('app_core.library_migration.shutil.copyfile', side_effect=changing):
            with self.assertRaisesRegex(ValueError, 'изменилась'):
                self.migrate()
        self.assertFalse(self.target.exists())

    def test_corrupt_original_is_rejected(self):
        original = self.source / self.library.row(self.fixture.sid)['original']
        original.write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            self.migrate()
        self.assertFalse(self.target.exists())

    def test_missing_derived_and_absolute_paths_are_rejected(self):
        with self.library.db:
            self.library.db.execute('UPDATE sessions SET derived=?', ('/tmp/external',))
        with self.assertRaisesRegex(ValueError, 'неверный путь'):
            self.migrate()
        self.assertFalse(self.target.exists())

    def test_symlinks_are_not_followed(self):
        (self.source / 'unexpected').symlink_to(self.source.parent)
        with self.assertRaisesRegex(ValueError, 'символическую ссылку'):
            self.migrate()
        self.assertFalse(self.target.exists())

    def test_newer_schema_is_not_opened_or_downgraded(self):
        self.library.db.execute('PRAGMA user_version=999')
        with self.assertRaisesRegex(ValueError, 'версия библиотеки'):
            self.migrate()
        self.assertEqual(self.library.db.execute('PRAGMA user_version').fetchone()[0], 999)
        self.assertFalse(self.target.exists())

    def test_racing_destination_is_preserved(self):
        def collision(stage, target):
            target.mkdir()
            (target / 'keep').write_text('new data')
            publish_exclusive(stage, target)
        with patch('app_core.library_migration.publish_exclusive', side_effect=collision):
            with self.assertRaises(OSError):
                self.migrate()
        self.assertEqual((self.target / 'keep').read_text(), 'new data')

    def test_same_or_nested_destination_is_rejected(self):
        for target in (self.source, self.source / 'nested', self.source.parent):
            with self.assertRaisesRegex(ValueError, 'отдельную папку'):
                migrate_library(self.source, target)

    def test_lock_prevents_second_shell(self):
        with library_lock(self.target):
            with self.assertRaisesRegex(ValueError, 'уже открыта'):
                with library_lock(self.target):
                    self.fail('Second process acquired the library')

    def test_native_cache_override_keeps_legacy_cli_default(self):
        with patch.dict(os.environ, {}, clear=True), patch('pathlib.Path.home', return_value=self.source.parent):
            legacy = Paths()
            self.assertEqual(legacy.root.name, 'org.local.lapscope')
        cache = self.target.parent / 'native-cache'
        with patch.dict(os.environ, {'LAPSCOPE_DATA_DIR': str(self.target), 'LAPSCOPE_CACHE_DIR': str(cache)}):
            paths = Paths()
            self.assertEqual(paths.root, self.target)
            self.assertEqual(paths.cache, cache)


if __name__ == '__main__':
    unittest.main()
