"""Atomic original ingestion and a transactional, persistent library index."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import sqlite3
import threading
import time
import uuid

from .viewer_settings import (CHART_LINE_WIDTH_DEFAULT, SMOOTHING_DEFAULT, TRAJECTORY_COLORS, current_chart_line_width, current_smoothing, current_trajectory_colors, valid_chart_layout, valid_chart_line_width, valid_map_split, valid_smoothing,
                              valid_trajectory_colors, valid_trajectory_width)
from .paths import ANALYSIS_VERSION
from .track_sectors import TrackSectors, SCHEMA as TRACK_SECTORS_SCHEMA
from .session_info import recording_start_time, recording_sort_key

EXTENSIONS = {'.xrz', '.hrz', '.xrk'}
ARRAYS = {'time_ms', 'speed_kmh', 'latitude_deg', 'longitude_deg', 'rpm', 'temperatures'}
ATTRIBUTE_LIMITS = {'kart_type': 16, 'kart_id': 64, 'kart_number': 40, 'tire_id': 64,
                    'weather': 160, 'notes': 5000, 'track_name': 160, 'configuration': 160,
                    'driver_name': 160, 'vehicle_name': 160, 'event_name': 160}
SCHEMA_VERSION = 3


def write_json(path, value):
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False), encoding='utf-8')
    os.replace(temporary, path)


def manifest_for(source, digest):
    candidates = [source.with_name(source.name + '.json'), source.parent.parent / (source.name + '.json')]
    if source.suffix.lower() == '.xrk':
        candidates += [source.parent.parent / (source.stem + ext + '.json') for ext in ('.xrz', '.hrz')]
    for path in candidates:
        try:
            if not path.is_file():
                continue
            text = path.read_text(encoding='utf-8')
        except PermissionError:
            # A selected recording may be readable while Sandbox denies an
            # optional sibling/parent sidecar. Only lack of access is optional:
            # malformed or mismatched readable manifests must still fail.
            continue
        manifest = json.loads(text)
        known = [manifest.get(k, {}).get('sha256') for k in ('original', 'xrk')]
        if digest not in known:
            raise ValueError('SHA-256 не совпадает с манифестом ' + path.name)
        return manifest
    return {}


class Library(TrackSectors):
    def __init__(self, paths):
        self.paths = paths
        self.lock = threading.RLock()
        self._outlines = {}
        self._device_listings = {}
        self.db = sqlite3.connect(paths.root / 'library.sqlite', check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        if self.db.execute('PRAGMA user_version').fetchone()[0] > SCHEMA_VERSION:
            self.db.close()
            raise RuntimeError('Библиотека создана новой версией Phasta; обновите приложение')
        self.db.executescript('''PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, source_name TEXT NOT NULL,
                original TEXT NOT NULL, status TEXT NOT NULL, created REAL NOT NULL,
                derived TEXT, summary TEXT, error TEXT);
            CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS session_attributes(session_id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS catalogs(id TEXT PRIMARY KEY, kind TEXT NOT NULL,
                name TEXT NOT NULL, name_key TEXT NOT NULL, kart_type TEXT NOT NULL DEFAULT '',
                UNIQUE(kind,name_key,kart_type));
            ''')
        self.db.executescript(TRACK_SECTORS_SCHEMA)
        self.db.execute(f'PRAGMA user_version={SCHEMA_VERSION}')
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO catalogs VALUES ('rental-default','tires',?,?, '')",
                            ('Стандартная прокатная шина', 'стандартная прокатная шина'))
            self.db.execute("UPDATE sessions SET status=CASE WHEN derived IS NULL THEN 'interrupted' ELSE 'ready' END, error='Анализ прерван; повторите импорт' WHERE status='analyzing'")
            for row in self.db.execute('SELECT id,data FROM jobs').fetchall():
                job = json.loads(row['data'])
                if job['status'] in ('queued', 'running'):
                    job.update(status='interrupted', message='Работа прервана при закрытии приложения')
                    self.db.execute('UPDATE jobs SET data=? WHERE id=?', (json.dumps(job), row['id']))
        # Finish or roll back a deletion interrupted between filesystem and SQLite writes.
        for stage in self.paths.staging.glob('delete-*'):
            session_id = stage.name.removeprefix('delete-')
            if re.fullmatch('[a-f0-9]{64}', session_id):
                self._finish_delete(session_id, stage)

    def save_job(self, job):
        with self.lock, self.db:
            self.db.execute('INSERT OR REPLACE INTO jobs VALUES (?,?)', (job['id'], json.dumps(job, ensure_ascii=False)))

    def jobs(self):
        with self.lock:
            return [json.loads(r[0]) for r in self.db.execute('SELECT data FROM jobs ORDER BY rowid DESC LIMIT 100')]

    def settings(self, update=None):
        with self.lock, self.db:
            row = self.db.execute('SELECT data FROM settings WHERE id=1').fetchone()
            data = {'offsets': {}, 'arcgis_offsets': {}, 'language': 'en',
                    'smoothing': SMOOTHING_DEFAULT, 'driving_zones': True, 'follow_cursor': True, 'chart_layout': [], 'map_split': None,
                    'trajectory_colors': TRAJECTORY_COLORS.copy(), 'trajectory_width': 2,
                    'chart_line_width': CHART_LINE_WIDTH_DEFAULT, 'device_permissions_notice': False}
            if row:
                data.update(json.loads(row[0]))
                data['smoothing'] = current_smoothing(data)
                data['chart_line_width'] = current_chart_line_width(data)
                if valid_trajectory_colors(data.get('trajectory_colors')):
                    data['trajectory_colors'] = current_trajectory_colors(data['trajectory_colors'])
            if update is not None:
                # Validate the complete patch before writing: a bad preference must
                # never partially change the language or discard map settings.
                if not isinstance(update, dict):
                    raise ValueError('Настройки должны быть объектом')
                if 'language' in update and update['language'] not in ('ru', 'en'):
                    raise ValueError('Язык интерфейса: ru или en')
                if 'smoothing' in update and not valid_smoothing(update['smoothing']):
                    raise ValueError('Выберите целое число точек сглаживания от 1 до 8')
                if 'driving_zones' in update and type(update['driving_zones']) is not bool:
                    raise ValueError('Отображение торможения и разгона: true или false')
                if 'follow_cursor' in update and type(update['follow_cursor']) is not bool:
                    raise ValueError('Слежение за курсором: true или false')
                if 'device_permissions_notice' in update and type(update['device_permissions_notice']) is not bool:
                    raise ValueError('Предупреждение о разрешениях: true или false')
                if 'chart_layout' in update and not valid_chart_layout(update['chart_layout']):
                    raise ValueError('Некорректный список графиков')
                if 'map_split' in update and not valid_map_split(update['map_split']):
                    raise ValueError('Некорректный размер карты')
                if 'trajectory_colors' in update and not valid_trajectory_colors(update['trajectory_colors']):
                    raise ValueError('Укажите четыре цвета траекторий в формате #RRGGBB')
                if 'trajectory_width' in update and not valid_trajectory_width(update['trajectory_width']):
                    raise ValueError('Толщина траектории: от 0,5 до 6 с шагом 0,5')
                if 'chart_line_width' in update and not valid_chart_line_width(update['chart_line_width']):
                    raise ValueError('Толщина линий графиков: от 0,5 до 5 с шагом 0,5')
                data.update(update)
                # Marker: smoothing was already written with the new default and is not replaced any more.
                data['smoothing_default'] = SMOOTHING_DEFAULT
                data['chart_line_width_default'] = CHART_LINE_WIDTH_DEFAULT
                self.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps(data, ensure_ascii=False),))
            return data

    def row(self, session_id):
        with self.lock:
            row = self.db.execute('SELECT * FROM sessions WHERE id=?', (session_id,)).fetchone()
            if row is None:
                raise KeyError('Заезд не найден')
            return dict(row)

    def describe(self, row):
        summary = json.loads(row['summary'] or '{}')
        if 'listing' not in summary:
            # The immutable device listing is available before analysis and in older manifests.
            with self.lock:
                if row['id'] not in self._device_listings:
                    try:
                        manifest = json.loads((self.paths.manifests / (row['id'] + '.json')).read_text())
                        self._device_listings[row['id']] = manifest.get('listing', {})
                    except (OSError, ValueError):
                        self._device_listings[row['id']] = {}
                summary['listing'] = self._device_listings[row['id']]
        attributes = self.attributes(row['id'])
        metadata = summary.get('metadata') or {}
        if not isinstance(metadata, dict):
            metadata = {}
        try:
            source_size = (self.paths.root / row['original']).stat().st_size
        except OSError:
            source_size = None
        return {k: v for k, v in {**summary, 'id': row['id'], 'session_id': row['id'],
                'source_name': row['source_name'], 'source_size': source_size, 'status': row['status'], 'error': row['error'],
                'created': row['created'], 'imported_at': row['created'], 'attributes': attributes,
                'sector_binding': self.sector_binding(row['id']),
                'start_time': recording_start_time(summary),
                'recording_sort_key': recording_sort_key(summary),
                'driver_display': attributes['driver_name'] or metadata.get('Driver') or '',
                'vehicle_display': attributes['vehicle_name'] or metadata.get('Vehicle') or '',
                'event_display': attributes['event_name'] or metadata.get('Session') or '',
                'track_display': attributes['track_name'] or summary.get('track') or '',
                'configuration': attributes['configuration'], 'track_outline': self.track_outline(row),
                'lap_pace': [{'lap': lap['lap'], 'duration_ms': lap['duration_ms']}
                             for lap in summary.get('laps', []) if lap.get('type') == 'full'
                             and 'lap' in lap and 'duration_ms' in lap]
                }.items() if k not in ('source', 'quality', 'channels', 'parser_diagnostics', 'laps')}

    def _attributes(self, session_id):
        self.row(session_id)
        row = self.db.execute('SELECT data FROM session_attributes WHERE session_id=?', (session_id,)).fetchone()
        data = {key: '' for key in ATTRIBUTE_LIMITS}
        if row:
            data.update(json.loads(row['data']))
        return data

    def _validate_attributes(self, data, update):
        if not isinstance(update, dict) or any(key not in ATTRIBUTE_LIMITS for key in update):
            raise ValueError('Неизвестные атрибуты заезда')
        data = data.copy()
        for key, value in update.items():
            if not isinstance(value, str) or len(value) > ATTRIBUTE_LIMITS[key]:
                raise ValueError('Некорректное значение атрибута: ' + key)
            data[key] = value.strip()
        if data['kart_type'] not in ('', 'rental', 'sport'):
            raise ValueError('Тип карта: rental или sport')
        if data['kart_type'] == 'rental' and not data['tire_id']:
            data['tire_id'] = 'rental-default'
        if data['kart_type'] != 'rental' and data['tire_id'] == 'rental-default':
            data['tire_id'] = ''
        for key, kind in (('kart_id', 'karts'), ('tire_id', 'tires')):
            if not data[key]:
                continue
            entry = self.db.execute('SELECT * FROM catalogs WHERE id=? AND kind=?', (data[key], kind)).fetchone()
            if entry is None:
                raise ValueError('Модель карта или шина отсутствует в справочнике')
            if kind == 'karts' and entry['kart_type'] != data['kart_type']:
                raise ValueError('Модель не соответствует типу карта')
        return data

    def _write_attributes(self, session_id, data):
        self.db.execute('INSERT OR REPLACE INTO session_attributes VALUES (?,?)',
                        (session_id, json.dumps(data, ensure_ascii=False)))

    def attributes(self, session_id, update=None):
        """User annotations are independent of replaceable decoder output."""
        with self.lock, self.db:
            data = self._attributes(session_id)
            if update is not None:
                data = self._validate_attributes(data, update)
                self._write_attributes(session_id, data)
            return data

    def bulk_attributes(self, session_ids, update):
        """Validate every merged record before writing one atomic patch."""
        if (not isinstance(session_ids, list) or not 1 <= len(session_ids) <= 10000
                or not all(isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) for value in session_ids)):
            raise ValueError('Выберите от 1 до 10000 заездов')
        with self.lock, self.db:
            changes = [(session_id, self._validate_attributes(self._attributes(session_id), update))
                       for session_id in dict.fromkeys(session_ids)]
            for session_id, data in changes:
                self._write_attributes(session_id, data)
        return sorted((self.describe(self.row(session_id)) for session_id, _ in changes),
                      key=lambda session: session['recording_sort_key'], reverse=True)

    @staticmethod
    def _catalog_entry(row):
        entry = {'id': row['id'], 'name': row['name']}
        if row['kind'] == 'karts':
            entry['kart_type'] = row['kart_type']
        return entry

    def catalogs(self):
        with self.lock:
            result = {'karts': [], 'tires': []}
            for row in self.db.execute('SELECT * FROM catalogs ORDER BY name_key,id'):
                result[row['kind']].append(self._catalog_entry(row))
            return result

    def add_catalog_entry(self, kind, value):
        if kind not in ('karts', 'tires') or not isinstance(value, dict):
            raise ValueError('Неизвестный справочник')
        allowed = {'name', 'kart_type'} if kind == 'karts' else {'name'}
        if set(value) - allowed:
            raise ValueError('Неизвестные поля справочника')
        name, kart_type = value.get('name'), value.get('kart_type', '')
        if not isinstance(name, str) or not name.strip() or len(name) > 160:
            raise ValueError('Название должно содержать от 1 до 160 символов')
        name = ' '.join(name.split())
        if kind == 'karts' and kart_type not in ('rental', 'sport'):
            raise ValueError('Укажите тип карта: rental или sport')
        with self.lock, self.db:
            self.db.execute('INSERT OR IGNORE INTO catalogs VALUES (?,?,?,?,?)',
                            (uuid.uuid4().hex, kind, name, name.casefold(), kart_type))
            row = self.db.execute('SELECT * FROM catalogs WHERE kind=? AND name_key=? AND kart_type=?',
                                  (kind, name.casefold(), kart_type)).fetchone()
            return self._catalog_entry(row)

    def track_outline(self, row):
        """Small local preview of one valid lap, cached by immutable analysis version."""
        key = (row['id'], row['derived'])
        if key in self._outlines:
            return self._outlines[key]
        points = []
        if row['derived']:
            try:
                folder = self.paths.root / row['derived']
                metadata = json.loads((folder / 'viewer-metadata.json').read_text())
                eligible = [lap for lap in metadata['laps'] if lap.get('eligible')]
                lap = min(eligible, key=lambda item: item['duration_ms']) if eligible else None
                if lap:
                    number = int(lap['lap'])
                    samples = json.loads((folder / 'laps' / (str(number) + '.json')).read_text())
                    lat, lon = samples['latitude_deg'], samples['longitude_deg']
                    if len(lat) == len(lon) and len(lat) >= 2:
                        pairs = [(float(y), float(x)) for y, x in zip(lat, lon)]
                        if all(math.isfinite(y) and math.isfinite(x) and abs(y) <= 90 and abs(x) <= 180 for y, x in pairs):
                            cosine = math.cos(math.radians(pairs[0][0]))
                            xy = [((x - pairs[0][1]) * cosine, -(y - pairs[0][0])) for y, x in pairs]
                            xmin, xmax = min(x for x, y in xy), max(x for x, y in xy)
                            ymin, ymax = min(y for x, y in xy), max(y for x, y in xy)
                            scale = max(xmax - xmin, ymax - ymin)
                            if scale > 0:
                                indices = sorted({round(i * (len(xy) - 1) / 127) for i in range(128)})
                                points = [[round(.5 + (xy[i][0] - (xmin + xmax) / 2) / scale, 5),
                                           round(.5 + (xy[i][1] - (ymin + ymax) / 2) / scale, 5)] for i in indices]
            except (OSError, ValueError, KeyError, TypeError, OverflowError):
                # Missing/corrupt derived previews must not hide the library or invent a route.
                pass
        for previous in list(self._outlines):
            if previous[0] == row['id'] and previous != key:
                self._outlines.pop(previous, None)
        self._outlines[key] = points
        return points

    def sessions(self):
        with self.lock:
            return sorted((self.describe(dict(row)) for row in self.db.execute('SELECT * FROM sessions ORDER BY id')),
                          key=lambda session: session['recording_sort_key'], reverse=True)

    def _session_files(self, session_id):
        return (self.paths.originals / session_id, self.paths.derived / session_id,
                self.paths.manifests / (session_id + '.json'))

    def _finish_delete(self, session_id, stage):
        if self.db.execute('SELECT 1 FROM sessions WHERE id=?', (session_id,)).fetchone():
            for path in self._session_files(session_id):
                backup = stage / path.parent.name
                if backup.exists():
                    backup.rename(path)
        shutil.rmtree(stage)

    def delete_session(self, session_id):
        with self.lock:
            row = self.row(session_id)
            if row['status'] == 'analyzing':
                raise ValueError('Дождись завершения анализа перед удалением сессии.')
            stage = self.paths.staging / ('delete-' + session_id)
            stage.mkdir()
            try:
                for path in self._session_files(session_id):
                    if path.exists():
                        path.rename(stage / path.parent.name)
                with self.db:
                    self.db.execute('DELETE FROM session_attributes WHERE session_id=?', (session_id,))
                    self.db.execute('DELETE FROM session_sector_settings WHERE session_id=?', (session_id,))
                    self.db.execute('DELETE FROM sector_cache WHERE session_id=?', (session_id,))
                    self.db.execute('DELETE FROM sessions WHERE id=?', (session_id,))
            finally:
                self._finish_delete(session_id, stage)
            self._outlines.pop((session_id, row['derived']), None)
            self._device_listings.pop(session_id, None)

    def ingest(self, source, cancel, attributes=None):
        with self.lock:
            initial_attributes = self._validate_attributes({key: '' for key in ATTRIBUTE_LIMITS}, attributes if attributes is not None else {})
        source = Path(source).expanduser().resolve()
        if source.suffix.lower() not in EXTENSIONS or not source.is_file():
            raise ValueError('Поддерживаются существующие файлы XRZ, HRZ, XRK')
        temporary = self.paths.staging / ('original-' + uuid.uuid4().hex + '.part')
        digest = hashlib.sha256()
        try:
            with source.open('rb') as src, temporary.open('xb') as dst:
                while block := src.read(1024 * 1024):
                    cancel.check()
                    digest.update(block)
                    dst.write(block)
                dst.flush()
                os.fsync(dst.fileno())
            sha = digest.hexdigest()
            manifest = manifest_for(source, sha)
            with self.lock, self.db:
                known = self.db.execute('SELECT * FROM sessions WHERE id=?', (sha,)).fetchone()
                if known:
                    return dict(known), known['status'] == 'ready'
                folder = self.paths.originals / sha
                folder.mkdir(exist_ok=True)
                destination = folder / source.name
                os.replace(temporary, destination)
                write_json(self.paths.manifests / (sha + '.json'), manifest)
                self.db.execute('INSERT INTO sessions(id,source_name,original,status,created) VALUES (?,?,?,?,?)',
                                (sha, source.name, str(destination.relative_to(self.paths.root)), 'imported', time.time()))
                self._write_attributes(sha, initial_attributes)
                return self.row(sha), False
        finally:
            temporary.unlink(missing_ok=True)

    def install_prepared(self, source, sha, analysis, files, analysis_version, summary, attributes):
        """A ready session from a package (demo): the original + an already computed analysis, no worker.

        If a session with this SHA already exists, it is returned unchanged."""
        source, analysis = Path(source), Path(analysis)
        if not re.fullmatch(r'[a-f0-9]{64}', sha) or not re.fullmatch(r'[A-Za-z0-9._-]+', analysis_version):
            raise ValueError('Некорректный пакет сессии')
        relative_files = [Path(name) for name in files]
        if not relative_files or any(path.is_absolute() or '..' in path.parts for path in relative_files):
            raise ValueError('Некорректный пакет сессии')
        with self.lock:
            known = self.db.execute('SELECT * FROM sessions WHERE id=?', (sha,)).fetchone()
            if known:
                return dict(known)
            initial_attributes = self._validate_attributes({key: '' for key in ATTRIBUTE_LIMITS}, attributes)
            original = self.paths.staging / ('original-' + uuid.uuid4().hex + '.part')
            derived = self.paths.staging / ('prepared-' + uuid.uuid4().hex)
            folder = self.paths.originals / sha
            parent = self.paths.derived / sha
            placed = []
            try:
                digest = hashlib.sha256()
                with source.open('rb') as src, original.open('xb') as dst:
                    while block := src.read(1024 * 1024):
                        digest.update(block)
                        dst.write(block)
                    dst.flush()
                    os.fsync(dst.fileno())
                if digest.hexdigest() != sha:
                    raise ValueError('SHA-256 записи не совпадает с пакетом')
                for name in relative_files:
                    target = derived / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(analysis / name, target)
                # The original path in the package is empty: substitute a place in this library.
                summary = {**summary, 'source': str(folder / source.name)}
                if (derived / 'summary.json').is_file():
                    stored = json.loads((derived / 'summary.json').read_text(encoding='utf-8'))
                    write_json(derived / 'summary.json', {**stored, 'source': summary['source']})
                folder.mkdir(exist_ok=True)
                parent.mkdir(exist_ok=True)
                destination = folder / source.name
                os.replace(original, destination)
                placed.append(folder)
                output = parent / (analysis_version + '-' + uuid.uuid4().hex[:8])
                os.replace(derived, output)
                placed.append(parent)
                write_json(self.paths.manifests / (sha + '.json'), {})
                placed.append(self.paths.manifests / (sha + '.json'))
                with self.db:
                    self.db.execute('INSERT INTO sessions(id,source_name,original,status,created,derived,summary) VALUES (?,?,?,?,?,?,?)',
                                    (sha, source.name, str(destination.relative_to(self.paths.root)), 'ready', time.time(),
                                     str(output.relative_to(self.paths.root)), json.dumps(summary, ensure_ascii=False)))
                    self._write_attributes(sha, initial_attributes)
            except BaseException:
                for path in placed:
                    if path.is_dir():
                        shutil.rmtree(path, ignore_errors=True)
                    else:
                        path.unlink(missing_ok=True)
                raise
            finally:
                original.unlink(missing_ok=True)
                shutil.rmtree(derived, ignore_errors=True)
            return self.row(sha)

    def original_file(self, session_id):
        """Open only the indexed immutable file in this session's managed folder."""
        with self.lock:
            row = self.row(session_id)
            if not re.fullmatch(r'[a-f0-9]{64}', session_id):
                raise KeyError('Заезд не найден')
            name = row['source_name']
            if Path(name).name != name or not name or Path(name).suffix.lower() not in EXTENSIONS:
                raise KeyError('Исходный файл не найден')
            expected = self.paths.root / 'originals' / session_id / name
            target = (self.paths.root / row['original']).resolve()
            if target != expected or not target.is_file():
                raise KeyError('Исходный файл не найден')
            return target.open('rb'), name

    def state(self, session_id, status, error=None):
        with self.lock, self.db:
            self.db.execute('UPDATE sessions SET status=?, error=? WHERE id=?', (status, error, session_id))

    def publish(self, session_id, output, summary):
        # A new version is published only after the worker completes every file.
        parent = self.paths.derived / session_id
        parent.mkdir(exist_ok=True)
        destination = parent / (ANALYSIS_VERSION + '-' + uuid.uuid4().hex[:8])
        os.replace(output, destination)
        with self.lock, self.db:
            self.db.execute("UPDATE sessions SET status='ready',derived=?,summary=?,error=NULL WHERE id=?",
                            (str(destination.relative_to(self.paths.root)), json.dumps(summary, ensure_ascii=False), session_id))
        return self.describe(self.row(session_id))

    def derived(self, session_id):
        row = self.row(session_id)
        if not row['derived']:
            raise ValueError('Анализ заезда ещё не готов')
        return self.paths.root / row['derived']

    def metadata(self, session_id):
        data = json.loads((self.derived(session_id) / 'viewer-metadata.json').read_text())
        info = self.describe(self.row(session_id))
        data.update({key: info[key] for key in ('attributes', 'imported_at', 'start_time', 'recording_sort_key', 'driver_display', 'vehicle_display', 'event_display', 'track_display', 'configuration', 'track_outline')})
        # Read cached raw-GPS sector results only; opening a viewer never computes them.
        sectors = self.session_sectors(session_id)
        if sectors['status'] == 'ready':
            results = {lap['lap_id']: lap for lap in sectors['laps'] if lap['eligible']}
            for lap in data['laps']:
                result = results.get(lap['id'])
                if result:
                    crossings = result['crossing_ms']
                    lap['sector_boundaries_ms'] = [value - crossings[0] for value in crossings]
                    lap['sector_names'] = sectors['version']['sector_names']
        return data

    def sample(self, lap_id):
        session_id, number = lap_id.rsplit(':', 1)
        if not number.isdigit():
            raise KeyError('Круг не найден')
        return json.loads((self.derived(session_id) / 'laps' / (str(int(number)) + '.json')).read_text())

    def common_start_source(self, session_id):
        from .common_start import read_source
        return read_source(self.derived(session_id))

    def payload(self, session_id, *, common_start=False):
        data = self.metadata(session_id)
        data['laps'] = [{**lap, **self.sample(lap['id'])} for lap in data['laps']]
        if common_start:
            try:
                data['common_start_source'] = self.common_start_source(session_id)
            except FileNotFoundError:
                pass  # Older/sample-only libraries remain exportable.
        return data

    def close(self):
        with self.lock:
            self.db.close()
