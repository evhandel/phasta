"""Persistent local track identities, immutable layouts and raw-GPS sector cache.

User-authored layouts and selections live in SQLite, outside replaceable analysis
folders. The library lock protects snapshots/commits, not the geometry calculation.
"""
import json
import math
import re
import time
import uuid

DIRECTIONS = {'clockwise', 'counterclockwise', 'as_recorded'}

SCHEMA = '''
CREATE TABLE IF NOT EXISTS local_tracks(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, remote_id TEXT);
CREATE TABLE IF NOT EXISTS track_configurations(
    id TEXT PRIMARY KEY, track_id TEXT NOT NULL, name TEXT NOT NULL,
    direction TEXT NOT NULL, remote_id TEXT);
CREATE TABLE IF NOT EXISTS sector_sets(
    id TEXT PRIMARY KEY, configuration_id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL, current_version_id TEXT);
CREATE TABLE IF NOT EXISTS sector_versions(
    id TEXT PRIMARY KEY, sector_set_id TEXT NOT NULL, number INTEGER NOT NULL,
    created REAL NOT NULL, data TEXT NOT NULL, UNIQUE(sector_set_id, number));
CREATE TABLE IF NOT EXISTS session_sector_settings(
    session_id TEXT PRIMARY KEY, configuration_id TEXT,
    version_id TEXT, excluded_lap_ids TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS sector_cache(
    session_id TEXT NOT NULL, preparation_id TEXT NOT NULL,
    version_id TEXT NOT NULL, algorithm_version TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(session_id, preparation_id, version_id, algorithm_version));
'''


def _name(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 160:
        raise ValueError('Название должно содержать от 1 до 160 символов')
    return ' '.join(value.split())


def _fields(body, allowed):
    if not isinstance(body, dict) or set(body) - set(allowed):
        raise ValueError('Неизвестные поля разметки трассы')


def _json(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _local_id(value, label):
    if not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{32}', value):
        raise ValueError('Некорректный идентификатор ' + label)
    return value


MERGE_MISMATCH = {
    'start_mismatch': 'старт/финиш опорных кругов не совпадает',
    'geometry_mismatch': 'опорные траектории или длина круга различаются',
    'reverse_direction': 'направление движения различается',
}


class TrackSectors:
    def sector_binding(self, session_id):
        """Cheap poll signature: no GPS reads or derived calculations."""
        with self.lock:
            row = self.db.execute('''SELECT x.configuration_id,x.version_id,x.excluded_lap_ids,s.current_version_id
                FROM session_sector_settings x LEFT JOIN sector_sets s ON s.configuration_id=x.configuration_id
                WHERE x.session_id=?''', (session_id,)).fetchone()
            if row is None:
                return None
            result = dict(row)
            result['excluded_lap_ids'] = json.loads(result['excluded_lap_ids'])
            return result

    def tracks(self):
        with self.lock:
            tracks = [dict(row) for row in self.db.execute('SELECT * FROM local_tracks ORDER BY name,id')]
            configurations = self.db.execute('SELECT id FROM track_configurations ORDER BY name,id').fetchall()
            by_track = {track['id']: [] for track in tracks}
            for row in configurations:
                configuration = self._track_configuration(row['id'])
                configuration['preview'] = self._configuration_preview(configuration)
                by_track[configuration['track_id']].append(configuration)
            for track in tracks:
                track['configurations'] = by_track[track['id']]
            return {'tracks': tracks}

    def following_sessions(self, configuration_id):
        """Ready sessions that follow the current configuration version (pinned versions are not included)."""
        with self.lock:
            self._track_configuration(configuration_id)
            return [row['session_id'] for row in self.db.execute(
                """SELECT x.session_id FROM session_sector_settings x JOIN sessions s ON s.id=x.session_id
                   WHERE x.configuration_id=? AND x.version_id IS NULL AND s.status='ready' ORDER BY x.session_id""",
                (configuration_id,))]

    def _configuration_preview(self, configuration):
        """Mini-schematic of the current layout version; no schematic if the version is unreadable."""
        from .sectors import layout_preview
        try:
            return layout_preview(self._sector_version(configuration['current_version_id'], configuration['id']))
        except (ValueError, KeyError, TypeError):
            return None

    def _track_configuration(self, configuration_id):
        row = self.db.execute('''SELECT c.*,t.name AS track_name,s.id AS sector_set_id,
            s.source,s.current_version_id,v.number AS version_number
            FROM track_configurations c JOIN local_tracks t ON t.id=c.track_id
            JOIN sector_sets s ON s.configuration_id=c.id
            LEFT JOIN sector_versions v ON v.id=s.current_version_id WHERE c.id=?''',
            (configuration_id,)).fetchone()
        if row is None:
            raise KeyError('Конфигурация трассы не найдена')
        result = dict(row)
        result['bound_session_count'] = self.db.execute(
            'SELECT count(*) FROM session_sector_settings WHERE configuration_id=?', (configuration_id,)).fetchone()[0]
        result['following_session_count'] = self.db.execute(
            'SELECT count(*) FROM session_sector_settings WHERE configuration_id=? AND version_id IS NULL',
            (configuration_id,)).fetchone()[0]
        return result

    def _sector_version(self, version_id, configuration_id):
        row = self.db.execute('''SELECT v.data FROM sector_versions v JOIN sector_sets s ON s.id=v.sector_set_id
            WHERE v.id=? AND s.configuration_id=?''', (version_id, configuration_id)).fetchone()
        if row is None:
            raise ValueError('Версия не относится к выбранной конфигурации')
        return json.loads(row['data'])

    def track_configuration(self, configuration_id):
        with self.lock:
            configuration = self._track_configuration(configuration_id)
            version = self._sector_version(configuration['current_version_id'], configuration_id)
            versions = [dict(row) for row in self.db.execute(
                'SELECT id,number,created FROM sector_versions WHERE sector_set_id=? ORDER BY number DESC',
                (configuration['sector_set_id'],))]
            return {'configuration': configuration, 'version': version, 'versions': versions}

    def _insert_sector_version(self, configuration, layout, source_version_id=None):
        number = self.db.execute('SELECT coalesce(max(number),0)+1 FROM sector_versions WHERE sector_set_id=?',
                                 (configuration['sector_set_id'],)).fetchone()[0]
        version = {**layout, 'id': uuid.uuid4().hex, 'number': number, 'created': time.time(),
                   'configuration_id': configuration['id'], 'sector_set_id': configuration['sector_set_id'],
                   'source': 'local', 'source_version_id': source_version_id}
        self.db.execute('INSERT INTO sector_versions VALUES (?,?,?,?,?)',
                        (version['id'], configuration['sector_set_id'], number, version['created'], _json(version)))
        self.db.execute('UPDATE sector_sets SET current_version_id=? WHERE id=?',
                        (version['id'], configuration['sector_set_id']))
        return version

    def create_track_configuration(self, body):
        from .sectors import validate_layout
        _fields(body, ('track_id', 'track_name', 'name', 'direction', 'reference', 'gates', 'sector_names', 'session_id'))
        name = _name(body.get('name'))
        direction = body.get('direction', 'as_recorded')
        if not isinstance(direction, str) or direction not in DIRECTIONS:
            raise ValueError('Выберите направление движения')
        if bool(body.get('track_id')) == bool(body.get('track_name')):
            raise ValueError('Укажите существующую трассу или название новой')
        if body.get('track_id') is not None and (not isinstance(body['track_id'], str) or
                not re.fullmatch(r'[a-f0-9]{32}', body['track_id'])):
            raise ValueError('Некорректный идентификатор трассы')
        if body.get('session_id') is not None and (not isinstance(body['session_id'], str) or
                not re.fullmatch(r'[a-f0-9]{64}', body['session_id'])):
            raise ValueError('Некорректный идентификатор сессии')
        layout = validate_layout({key: body.get(key) for key in ('reference', 'gates', 'sector_names')})
        with self.lock, self.db:
            if body.get('session_id'):
                self.row(body['session_id'])
            track_id = body.get('track_id')
            if track_id:
                if not self.db.execute('SELECT 1 FROM local_tracks WHERE id=?', (track_id,)).fetchone():
                    raise KeyError('Трасса не найдена')
            else:
                track_name = _name(body.get('track_name'))
                existing = self._track_by_name(track_name)
                if existing:
                    raise ValueError(f'Трасса «{existing["name"]}» уже есть. Выберите её в списке трасс.')
                track_id = uuid.uuid4().hex
                self.db.execute('INSERT INTO local_tracks VALUES (?,?,NULL)', (track_id, track_name))
            configuration_id, sector_set_id = uuid.uuid4().hex, uuid.uuid4().hex
            self.db.execute('INSERT INTO track_configurations VALUES (?,?,?,?,NULL)',
                            (configuration_id, track_id, name, direction))
            self.db.execute('INSERT INTO sector_sets VALUES (?,?,?,NULL)', (sector_set_id, configuration_id, 'local'))
            self._insert_sector_version({'id': configuration_id, 'sector_set_id': sector_set_id}, layout)
            if body.get('session_id'):
                self._update_sector_settings(body['session_id'], {'configuration_id': configuration_id})
            return self.track_configuration(configuration_id)

    def install_package_sectors(self, session_id, package):
        """Ready layout and computed sectors from a session package (demo, app_core/demo_session.py).

        package: package_id, track_name, configuration_name, direction, layout
        (reference/gates/sector_names), results, algorithm_version.
        A session that already has its own sector settings (binding, unbinding or
        exclusions) is not changed. A track with the same name is reused, its
        configurations are not touched: the package adds its own, whose first version is
        marked package_id, and on reinstall it binds to that same one.
        Ready times go into the cache in one transaction with the binding — only if the session
        follows exactly the package version and the algorithm version matches; otherwise (the layout
        was changed, the algorithm changed) sectors are computed immediately, synchronously.
        Returns False if the session was already configured.
        """
        from .sectors import ALGORITHM_VERSION, validate_layout
        direction = package.get('direction', 'as_recorded')
        if not re.fullmatch(r'[a-f0-9]{64}', str(package.get('package_id', ''))) or direction not in DIRECTIONS:
            raise ValueError('Некорректная разметка пакета')
        package_id = package['package_id']
        layout = validate_layout({key: package['layout'].get(key) for key in ('reference', 'gates', 'sector_names')})
        results = package.get('results')
        if (not isinstance(results, list) or
                any(not isinstance(item, dict) or not str(item.get('lap_id', '')).startswith(session_id + ':')
                    for item in results)):
            raise ValueError('Некорректные секторы пакета')
        with self.lock, self.db:
            row = self.row(session_id)
            if self.db.execute('SELECT 1 FROM session_sector_settings WHERE session_id=?', (session_id,)).fetchone():
                return False
            found = self.db.execute('''SELECT s.configuration_id FROM sector_versions v
                JOIN sector_sets s ON s.id=v.sector_set_id
                WHERE json_extract(v.data,'$.package_id')=? ORDER BY v.created,v.id LIMIT 1''', (package_id,)).fetchone()
            if found:
                configuration_id = found['configuration_id']
            else:
                track = self._track_by_name(_name(package.get('track_name')))
                track_id = track['id'] if track else uuid.uuid4().hex
                if not track:
                    self.db.execute('INSERT INTO local_tracks VALUES (?,?,NULL)', (track_id, _name(package['track_name'])))
                configuration_id, sector_set_id = uuid.uuid4().hex, uuid.uuid4().hex
                self.db.execute('INSERT INTO track_configurations VALUES (?,?,?,?,NULL)',
                                (configuration_id, track_id, _name(package.get('configuration_name')), direction))
                self.db.execute('INSERT INTO sector_sets VALUES (?,?,?,NULL)', (sector_set_id, configuration_id, 'local'))
                self._insert_sector_version({'id': configuration_id, 'sector_set_id': sector_set_id},
                                            {**layout, 'package_id': package_id})
            self._update_sector_settings(session_id, {'configuration_id': configuration_id})
            configuration = self._track_configuration(configuration_id)
            version = self._sector_version(configuration['current_version_id'], configuration_id)
            prepared = (version.get('package_id') == package_id and
                        str(package.get('algorithm_version')) == str(ALGORITHM_VERSION))
            if prepared:
                key = (session_id, row['derived'] or '', version['id'], str(ALGORITHM_VERSION))
                self.db.execute('INSERT OR REPLACE INTO sector_cache VALUES (?,?,?,?,?)', (*key, _json(results)))
        if not prepared:
            self.session_sectors(session_id, calculate=True)
        return True

    def rename_track_configuration(self, configuration_id, body):
        _fields(body, ('name', 'track_name'))
        values = {key: _name(value) for key, value in body.items()}
        with self.lock, self.db:
            configuration = self._track_configuration(configuration_id)
            if 'name' in values:
                self.db.execute('UPDATE track_configurations SET name=? WHERE id=?', (values['name'], configuration_id))
            if 'track_name' in values:
                existing = self._track_by_name(values['track_name'], exclude=configuration['track_id'])
                if existing:
                    raise ValueError(f'Трасса «{existing["name"]}» уже есть. Перенесите конфигурацию в неё '
                                     'или объедините конфигурации.')
                self.db.execute('UPDATE local_tracks SET name=? WHERE id=?', (values['track_name'], configuration['track_id']))
            return self.track_configuration(configuration_id)

    def _track_by_name(self, name, exclude=None):
        """Track names are unique case-insensitively and ignoring extra spaces."""
        key = name.casefold()
        for row in self.db.execute('SELECT id,name FROM local_tracks ORDER BY id'):
            if row['id'] != exclude and ' '.join(row['name'].split()).casefold() == key:
                return dict(row)
        return None

    def _drop_empty_track(self, track_id):
        if self.db.execute('SELECT 1 FROM track_configurations WHERE track_id=?', (track_id,)).fetchone():
            return None
        self.db.execute('DELETE FROM local_tracks WHERE id=?', (track_id,))
        return track_id

    def _drop_configuration(self, configuration):
        """Deletes a configuration, its versions and the cache; session bindings are changed by the caller."""
        self.db.execute('''DELETE FROM sector_cache WHERE version_id IN
            (SELECT id FROM sector_versions WHERE sector_set_id=?)''', (configuration['sector_set_id'],))
        self.db.execute('DELETE FROM sector_versions WHERE sector_set_id=?', (configuration['sector_set_id'],))
        self.db.execute('DELETE FROM sector_sets WHERE id=?', (configuration['sector_set_id'],))
        self.db.execute('DELETE FROM track_configurations WHERE id=?', (configuration['id'],))
        return self._drop_empty_track(configuration['track_id'])

    def delete_track_configuration(self, configuration_id, body):
        """Bound sessions are unbound only with an explicit unbind_sessions."""
        _fields(body, ('unbind_sessions',))
        unbind = body.get('unbind_sessions', False)
        if not isinstance(unbind, bool):
            raise ValueError('Некорректное подтверждение отвязки сессий')
        with self.lock, self.db:
            configuration = self._track_configuration(configuration_id)
            bound = configuration['bound_session_count']
            if bound and not unbind:
                raise ValueError(f'Конфигурация используется в сессиях: {bound}. Подтвердите отвязку '
                                 'или объедините её с другой конфигурацией.')
            self.db.execute('''UPDATE session_sector_settings SET configuration_id=NULL, version_id=NULL
                WHERE configuration_id=?''', (configuration_id,))
            deleted_track = self._drop_configuration(configuration)
            return {'deleted_configuration_id': configuration_id, 'deleted_track_id': deleted_track,
                    'unbound_session_count': bound}

    def move_track_configuration(self, configuration_id, body):
        _fields(body, ('track_id',))
        track_id = _local_id(body.get('track_id'), 'трассы')
        with self.lock, self.db:
            configuration = self._track_configuration(configuration_id)
            target = self.db.execute('SELECT * FROM local_tracks WHERE id=?', (track_id,)).fetchone()
            if target is None:
                raise KeyError('Трасса не найдена')
            if track_id != configuration['track_id']:
                key = configuration['name'].casefold()
                for row in self.db.execute('SELECT name FROM track_configurations WHERE track_id=?', (track_id,)):
                    if row['name'].casefold() == key:
                        raise ValueError(f'В трассе «{target["name"]}» уже есть конфигурация «{row["name"]}». '
                                         'Объедините их или переименуйте конфигурацию.')
                self.db.execute('UPDATE track_configurations SET track_id=? WHERE id=?', (track_id, configuration_id))
                self._drop_empty_track(configuration['track_id'])
            return self.track_configuration(configuration_id)

    def merge_track_configuration(self, configuration_id, body):
        """Moves sessions into a compatible configuration and deletes the source one.

        A matching name does not prove it is the same track: the reference trajectories
        of the current versions are compared with the sector calculation tolerances.
        """
        from .sectors import reference_mismatch
        _fields(body, ('target_id',))
        target_id = _local_id(body.get('target_id'), 'конфигурации')
        if target_id == configuration_id:
            raise ValueError('Выберите другую конфигурацию для объединения')
        with self.lock, self.db:
            source = self._track_configuration(configuration_id)
            target = self._track_configuration(target_id)
            mismatch = reference_mismatch(
                self._sector_version(target['current_version_id'], target_id)['reference'],
                self._sector_version(source['current_version_id'], configuration_id)['reference'])
            if mismatch:
                raise ValueError(f'Нельзя объединить: {MERGE_MISMATCH.get(mismatch, mismatch)}. '
                                 'Это разные конфигурации трассы.')
            self.db.execute('''UPDATE session_sector_settings SET configuration_id=?, version_id=NULL
                WHERE configuration_id=?''', (target_id, configuration_id))
            deleted_track = self._drop_configuration(source)
            return {**self.track_configuration(target_id), 'merged_session_count': source['bound_session_count'],
                    'deleted_track_id': deleted_track}

    def save_sector_version(self, configuration_id, body):
        from .sectors import validate_layout
        _fields(body, ('reference', 'gates', 'sector_names', 'base_version_id'))
        with self.lock, self.db:
            configuration = self._track_configuration(configuration_id)
            if body.get('base_version_id') != configuration['current_version_id']:
                raise ValueError('Разметка уже изменилась; откройте актуальную версию перед сохранением')
            previous = self._sector_version(configuration['current_version_id'], configuration_id)
            if 'reference' in body and body['reference'] != previous['reference']:
                raise ValueError('Для другого старта или опорной траектории создайте отдельную конфигурацию')
            layout = validate_layout({'reference': previous['reference'], 'gates': body.get('gates'),
                                      'sector_names': body.get('sector_names')})
            self._insert_sector_version(configuration, layout, previous['id'])
            return self.track_configuration(configuration_id)

    def _sector_settings(self, session_id):
        self.row(session_id)
        row = self.db.execute('SELECT * FROM session_sector_settings WHERE session_id=?', (session_id,)).fetchone()
        if row is None:
            return {'configuration_id': None, 'version_id': None, 'excluded_lap_ids': []}
        return {'configuration_id': row['configuration_id'], 'version_id': row['version_id'],
                'excluded_lap_ids': json.loads(row['excluded_lap_ids'])}

    def _update_sector_settings(self, session_id, update):
        _fields(update, ('configuration_id', 'version_id', 'excluded_lap_ids'))
        settings = self._sector_settings(session_id)
        if 'configuration_id' in update and update['configuration_id'] != settings['configuration_id']:
            settings['version_id'] = None
        settings.update(update)
        configuration_id = settings['configuration_id']
        if configuration_id is not None:
            if not isinstance(configuration_id, str):
                raise ValueError('Некорректная конфигурация трассы')
            self._track_configuration(configuration_id)
        if settings['version_id'] is not None:
            if not configuration_id or not isinstance(settings['version_id'], str):
                raise ValueError('Выберите конфигурацию для версии разметки')
            self._sector_version(settings['version_id'], configuration_id)
        excluded = settings['excluded_lap_ids']
        if (not isinstance(excluded, list) or len(excluded) > 10000 or
                any(not isinstance(item, str) or not re.fullmatch(re.escape(session_id) + r':\d+', item) for item in excluded)):
            raise ValueError('Исключённые круги должны принадлежать текущей сессии')
        settings['excluded_lap_ids'] = list(dict.fromkeys(excluded))
        self.db.execute('INSERT OR REPLACE INTO session_sector_settings VALUES (?,?,?,?)',
                        (session_id, configuration_id, settings['version_id'], _json(settings['excluded_lap_ids'])))
        return settings

    def update_session_sectors(self, session_id, update):
        with self.lock, self.db:
            self._update_sector_settings(session_id, update)
        return self.session_sectors(session_id)

    def _raw_sector_data(self, row):
        if not row['derived']:
            raise FileNotFoundError('Исходные GPS-отсчёты пока недоступны')
        import pyarrow.parquet as pq
        gps = pq.read_table(self.paths.root / row['derived'] / 'gps.parquet').to_pydict()
        summary = json.loads(row['summary'] or '{}')
        laps = [{**lap, 'id': row['id'] + ':' + str(lap['lap']), 'lap_id': row['id'] + ':' + str(lap['lap'])}
                for lap in summary.get('laps', [])]
        gap = summary.get('quality', {}).get('gap_threshold_ms')
        if not isinstance(gap, (int, float)) or not math.isfinite(gap) or gap <= 0:
            # Older imports may omit the summary field. Use the same original-
            # sample interval rule as telemetry.analyze, never viewer sampling.
            from statistics import median
            times = gps.get('time_ms', [])
            intervals = [b - a for a, b in zip(times, times[1:]) if b > a]
            gap = max(200., median(intervals) * 3) if intervals else 200.
        return gps, laps, gap

    # How many of the track's best laps to try when looking for one compatible with the layout: beyond that it is slow and pointless.
    BRAKING_CANDIDATES = 30
    # Search window for a point on the reference line around the expected place by lap length proportion (as in _compatible).
    BRAKING_WINDOW_M = 60.

    def braking_markers(self, body):
        """Braking markers of the track's best lap on the layout reference line — landmarks for sector boundaries.

        The lap is the fastest full lap among the track's ready sessions with the same name (case and
        extra spaces do not matter) whose trajectory is compatible with the reference line (the same checks as in
        the sector calculation). The events are the same as the braking markers in the viewer
        (app_core/driving_events.py). Saves nothing and does not affect sectors."""
        import numpy as np
        from .driving_events import driving_events
        from .sectors import SectorError, _compatible, _project, _reference
        _fields(body, ('track_name', 'reference'))
        reference, ref_points, ref_progress = _reference(body.get('reference'))
        name = body.get('track_name')
        key = ' '.join(str(name or '').split()).casefold()
        if not isinstance(name, str) or not key:
            return {'lap': None, 'markers': []}
        candidates = []
        for session in self.sessions():
            title = session.get('track_display') or session.get('track') or ''
            if session.get('status') != 'ready' or ' '.join(title.split()).casefold() != key:
                continue
            try:
                laps = json.loads((self.derived(session['id']) / 'viewer-metadata.json').read_text())['laps']
            except (OSError, ValueError, KeyError):
                continue
            candidates += [(lap['duration_ms'], session, lap) for lap in laps
                           if lap.get('type') == 'full' and lap.get('eligible') and isinstance(lap.get('duration_ms'), int)]
        candidates.sort(key=lambda item: (item[0], item[1]['id'], item[2]['lap']))
        for _, session, lap in candidates[:self.BRAKING_CANDIDATES]:
            try:
                sample = self.sample(lap['id'])
                lat = np.array([np.nan if v is None else v for v in sample['latitude_deg']], dtype=float)
                lon = np.array([np.nan if v is None else v for v in sample['longitude_deg']], dtype=float)
            except (OSError, ValueError, KeyError, TypeError):
                continue
            usable = np.isfinite(lat) & np.isfinite(lon)
            if usable.sum() < 10:
                continue
            points = _project(lat[usable], lon[usable], reference['origin'])
            try:
                expected = _compatible(points, reference, ref_points, ref_progress)
            except SectorError:
                continue
            row_of = np.cumsum(usable) - 1
            markers = []
            for event in driving_events(sample):
                if event['kind'] != 'braking' or not usable[event['index']]:
                    continue
                row = row_of[event['index']]
                markers.append({'position_m': round(self._nearest_on_reference(points[row], expected[row], ref_points, ref_progress), 1)})
            return {'lap': {'session_id': session['id'], 'lap': lap['lap'], 'time': lap.get('time') or '',
                            'duration_ms': lap['duration_ms'], 'date': session.get('date') or '',
                            'start_time': session.get('start_time') or '', 'driver': session.get('driver_display') or ''},
                    'markers': markers}
        return {'lap': None, 'markers': []}

    def _nearest_on_reference(self, point, expected, ref_points, ref_progress):
        """Nearest point of the reference line in a window around the expected position: no jump to the neighboring hairpin."""
        import numpy as np
        best, position = math.inf, float(expected)
        lo, hi = expected - self.BRAKING_WINDOW_M, expected + self.BRAKING_WINDOW_M
        for i in range(len(ref_points) - 1):
            if ref_progress[i + 1] < lo or ref_progress[i] > hi:
                continue
            a, b = ref_points[i], ref_points[i + 1]
            d = b - a
            ratio = min(1., max(0., float(np.dot(point - a, d) / (np.dot(d, d) or 1.))))
            distance = float(np.linalg.norm(point - (a + d * ratio)))
            if distance < best:
                best, position = distance, float(ref_progress[i] + ratio * (ref_progress[i + 1] - ref_progress[i]))
        return position

    def sector_reference(self, session_id):
        from .sectors import build_reference, default_gates, validate_layout
        row = self.row(session_id)
        gps, laps, gap = self._raw_sector_data(row)
        candidates = sorted((lap for lap in laps if lap.get('type') == 'full'), key=lambda lap: lap['duration_ms'])
        for lap in candidates:
            try:
                reference = build_reference(gps, lap, gap)
                layout = validate_layout({'reference': reference, 'gates': default_gates(reference),
                                          'sector_names': ['S1', 'S2', 'S3']})
            except ValueError:
                continue
            return {**layout, 'source_lap_id': lap['id']}
        raise ValueError('Нет полного круга с пригодной GPS-траекторией для разметки')

    def _sector_snapshot(self, session_id):
        row = self.row(session_id)
        settings = self._sector_settings(session_id)
        configuration = self._track_configuration(settings['configuration_id']) if settings['configuration_id'] else None
        version = (self._sector_version(settings['version_id'] or configuration['current_version_id'], configuration['id'])
                   if configuration else None)
        return row, settings, configuration, version

    def recalculate_sectors(self, session_id, cancel, update):
        update(0, 'Подготовка секторов')
        result = self.session_sectors(session_id, calculate=True, force=True, cancel=cancel, update=update)
        if result['status'] != 'ready':
            raise ValueError(result.get('detail') or 'Выберите разметку секторов перед пересчётом')
        return {'session_id': session_id, 'version_id': result['version']['id']}

    def session_sectors(self, session_id, *, calculate=False, force=False, cancel=None, update=None):
        """Reads never analyse GPS; an explicit background job fills missing cache."""
        from .sectors import ALGORITHM_VERSION, calculate_laps, summarize
        while True:
            if cancel:
                cancel.check()
            with self.lock:
                row, settings, configuration, version = self._sector_snapshot(session_id)
                response = {**settings, 'configuration': configuration, 'version': version,
                            'laps': [], 'summary': None, 'status': 'unconfigured'}
                if version is None:
                    return response
                key = (session_id, row['derived'] or '', version['id'], str(ALGORITHM_VERSION))
                cached = self.db.execute('''SELECT data FROM sector_cache WHERE session_id=? AND preparation_id=?
                    AND version_id=? AND algorithm_version=?''', key).fetchone()
                if not cached and not calculate:
                    response['status'] = 'pending'
                    return response
                if force:
                    cached = None
            failure = None
            if cached:
                results = json.loads(cached['data'])
            else:
                try:
                    if update:
                        update(.05, 'Чтение исходных GPS-данных', completed_laps=0, total_laps=0)
                    gps, laps, gap = self._raw_sector_data(row)
                    def progress(done, total):
                        if cancel:
                            cancel.check()
                        if update:
                            update(.1 + .85 * done / max(total, 1), 'Расчёт секторов',
                                   completed_laps=done, total_laps=total)
                    results = calculate_laps(gps, laps, version, gap,
                                            **({'on_progress': progress} if cancel or update else {}))
                except (FileNotFoundError, OSError, ValueError, KeyError) as exc:
                    failure = str(exc)
                    results = []
            with self.lock, self.db:
                if cancel:
                    cancel.check()
                current_row, current_settings, current_configuration, current_version = self._sector_snapshot(session_id)
                if (current_row['derived'] != row['derived'] or current_version is None or
                        current_version['id'] != version['id']):
                    # A slow old calculation never supplies rows for a new layout
                    # or newly prepared recording. Re-read the complete snapshot.
                    continue
                response.update(current_settings, configuration=current_configuration)
                if failure is not None:
                    response.update(status='unavailable', reason='raw_gps_unavailable', detail=failure)
                    return response
                if not cached:
                    self.db.execute('INSERT OR REPLACE INTO sector_cache VALUES (?,?,?,?,?)', (*key, _json(results)))
                    self.db.execute('DELETE FROM sector_cache WHERE session_id=? AND preparation_id<>?',
                                    (session_id, row['derived']))
                summary = summarize(results, current_settings['excluded_lap_ids'])
                for source, name in zip(summary['sources'], version['sector_names']):
                    source['name'] = name
                response.update(status='ready', laps=results, summary=summary)
                return response
