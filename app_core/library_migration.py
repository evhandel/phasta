"""Copy a closed legacy library into a new location; never merge or remove it.

SQLite backup includes committed WAL records. A second inventory rejects sources
changed during the copy. Publication is an exclusive atomic rename on macOS, so
errors or interruption leave the destination absent and the source usable.
"""
from contextlib import contextmanager, closing
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import tempfile
import time

from .library import Library, SCHEMA_VERSION


@contextmanager
def library_lock(root):
    """New shells cooperate before creating or opening the same library."""
    root = Path(root).resolve()
    root.parent.mkdir(parents=True, exist_ok=True)
    with (root.parent / ('.' + root.name + '.lock')).open('a+b') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('Эта библиотека уже открыта в другом окне Phasta.') from None
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def inventory(root):
    result = {}
    def visit(folder):
        for path in sorted(folder.iterdir()):
            relative = path.relative_to(root)
            # Disposable caches/logs are not user data. Never follow symlinks.
            if relative.parts[0] in ('cache', 'logs'):
                continue
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError('Библиотека содержит символическую ссылку: ' + str(relative))
            if stat.S_ISDIR(info.st_mode):
                result[relative] = ('directory',)
                visit(path)
            elif stat.S_ISREG(info.st_mode):
                # SHM is coordination, not data; reads can change it. WAL is
                # monitored but consumed through SQLite backup, not file copy.
                if len(relative.parts) == 1 and path.name.endswith('.sqlite-shm'):
                    continue
                result[relative] = (info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino)
            else:
                raise ValueError('Неподдерживаемый файл: ' + str(relative))
    visit(root)
    return result


def backup_database(source, target):
    wal = source.with_name(source.name + '-wal')
    # A closed/checkpointed WAL database needs no journal replay. Immutable
    # prevents SQLite creating an empty WAL/SHM in that source folder. Any
    # concurrent writer is still rejected by the before/after inventory.
    immutable = not wal.exists() or wal.stat().st_size == 0
    query = '?mode=ro' + ('&immutable=1' if immutable else '')
    with closing(sqlite3.connect(source.as_uri() + query, uri=True, timeout=2)) as old:
        with closing(sqlite3.connect(target)) as new:
            deadline = time.monotonic() + 30
            def progress(*_):
                if time.monotonic() > deadline:
                    raise ValueError('База занята. Закройте прежнюю Phasta и повторите перенос.')
            old.backup(new, pages=256, progress=progress, sleep=.05)
            if new.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise ValueError('Повреждена база данных: ' + source.name)


def publish_exclusive(stage, target):
    if sys.platform == 'darwin':
        # Unlike os.rename(), RENAME_EXCL cannot replace even an empty folder.
        libc = ctypes.CDLL(None, use_errno=True)
        rename = libc.renamex_np
        rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        rename.restype = ctypes.c_int
        if rename(os.fsencode(stage), os.fsencode(target), 4) != 0:
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code), str(target))
    else:
        raise RuntimeError('Перенос библиотеки поддерживается в macOS.')


def migrate_library(source, destination):
    """Caller holds library_lock(destination); destination must not exist."""
    source, destination = Path(source).resolve(), Path(destination).resolve()
    if source == destination or source in destination.parents or destination in source.parents:
        raise ValueError('Выберите отдельную папку прежней библиотеки.')
    if destination.exists():
        raise ValueError('Новая библиотека уже существует. Объединение библиотек не поддерживается.')
    if not (source / 'library.sqlite').is_file():
        raise ValueError('Выберите папку библиотеки с файлом library.sqlite.')
    before = inventory(source)
    destination.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix='.' + destination.name + '.migration-', dir=destination.parent))
    try:
        for relative, signature in before.items():
            target = stage / relative
            if signature == ('directory',):
                target.mkdir(parents=True, exist_ok=True)
            elif len(relative.parts) == 1 and relative.name.endswith(('.sqlite-wal', '.sqlite-journal')):
                continue
            elif len(relative.parts) == 1 and relative.suffix == '.sqlite':
                backup_database(source / relative, target)
            else:
                shutil.copyfile(source / relative, target)
                target.chmod(0o600)
                if digest(target) != digest(source / relative):
                    raise ValueError('Файл изменился при переносе: ' + str(relative))
        if inventory(source) != before:
            raise ValueError('Прежняя библиотека изменилась. Закройте прежнюю Phasta и повторите перенос.')
        with closing(sqlite3.connect(stage / 'library.sqlite')) as db:
            version = db.execute('PRAGMA user_version').fetchone()[0]
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not 1 <= version <= SCHEMA_VERSION or not {'sessions', 'settings', 'jobs'} <= tables:
                raise ValueError('Неподдерживаемая версия библиотеки. Обновите Phasta.')
        # Recover interrupted operations and upgrade only the staged copy.
        # Avoid inheriting the real runtime cache directory during validation.
        class StagedPaths:
            root = stage
            cache = stage / 'cache'
            originals = stage / 'originals'
            manifests = stage / 'manifests'
            derived = stage / 'derived'
            staging = stage / 'staging'
            logs = stage / 'logs'
        for name in ('cache', 'originals', 'manifests', 'derived', 'staging', 'logs'):
            getattr(StagedPaths, name).mkdir(exist_ok=True)
        library = Library(StagedPaths())
        try:
            rows = library.db.execute('SELECT id,original,derived FROM sessions').fetchall()
            for row in rows:
                for column in ('original', 'derived'):
                    if row[column] is None and column == 'derived':
                        continue
                    value = Path(row[column])
                    resolved = (stage / value).resolve()
                    if value.is_absolute() or stage not in resolved.parents or not resolved.exists():
                        raise ValueError('Отсутствует файл или неверный путь в библиотеке: ' + column)
                if digest(stage / row['original']) != row['id']:
                    raise ValueError('SHA-256 оригинала не совпадает с индексом библиотеки.')
        finally:
            library.close()
        report = {'format': 1, 'sessions': len(rows), 'source_preserved': True,
                  'copied_files': sum(signature != ('directory',) for signature in before.values()),
                  'completed_at': time.time()}
        (stage / 'migration.json').write_text(json.dumps(report, indent=2) + '\n')
        publish_exclusive(stage, destination)
        return report
    finally:
        if stage.exists():
            shutil.rmtree(stage)
