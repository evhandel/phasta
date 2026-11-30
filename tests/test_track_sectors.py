"""Track identity, migration, immutable versions, raw-data cache and API boundary."""
import http.client
import json
import math
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import pyarrow as pa
import pyarrow.parquet as pq

from app_backend.api import API
from app_core.analysis_service import AnalysisService
from app_core.jobs import Cancellation, Jobs
from app_core.library import Library, SCHEMA_VERSION
from app_core.paths import Paths


class TrackSectorsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)
        original = Path(self.tmp.name) / 'recording.xrz'
        original.write_bytes(b'original test recording')
        self.row, _ = self.library.ingest(original, Cancellation())
        self.sid = self.row['id']
        self.publish()

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def publish(self):
        folder = self.paths.staging / 'output'
        folder.mkdir()
        gps = {'time_ms': [], 'latitude_deg': [], 'longitude_deg': [],
               'valid_for_analysis': [], 'quality_flags': [], 'speed_m_s': [], 'speed_kmh': []}
        laps, start = [], 0
        for number, duration in enumerate([20000, 21000, 22000], 1):
            laps.append({'lap': number, 'type': 'full', 'start_ms': start,
                         'end_ms': start + duration, 'duration_ms': duration})
            for index in range(201 if number == 3 else 200):
                angle = index / 200 * 2 * math.pi
                gps['time_ms'].append(start + duration * index / 200)
                gps['latitude_deg'].append(40 + 100 * math.sin(angle) / 111195)
                gps['longitude_deg'].append(44 + 100 * math.cos(angle) / (111195 * math.cos(math.radians(40))))
                gps['valid_for_analysis'].append(True)
                gps['quality_flags'].append(0)
                gps['speed_m_s'].append(2 * math.pi * 100 / (duration / 1000))
                gps['speed_kmh'].append(gps['speed_m_s'][-1] * 3.6)
            start += duration
        pq.write_table(pa.table(gps), folder / 'gps.parquet')
        self.library.publish(self.sid, folder, {'track': 'Device track', 'laps': laps,
                                               'quality': {'gap_threshold_ms': 330}})

    def create(self, **extra):
        draft = self.library.sector_reference(self.sid)
        body = {key: draft[key] for key in ('reference', 'gates', 'sector_names')}
        body.update(track_name='Local track', name='Main', direction='clockwise', session_id=self.sid)
        body.update(extra)
        return self.library.create_track_configuration(body)

    def save(self, detail):
        version = detail['version']
        gates = [dict(gate) for gate in version['gates']]
        gates[0]['position_m'] += 5
        return self.library.save_sector_version(detail['configuration']['id'], {
            'base_version_id': version['id'], 'reference': version['reference'],
            'gates': gates, 'sector_names': version['sector_names']})

    def test_schema_two_migration_does_not_bind_by_device_track_name(self):
        self.library.attributes(self.sid, {'notes': 'preserve', 'track_name': 'Local track'})
        self.library.close()
        with sqlite3.connect(self.paths.root / 'library.sqlite') as db:
            for table in ['sector_cache', 'session_sector_settings', 'sector_versions', 'sector_sets',
                          'track_configurations', 'local_tracks']:
                db.execute('DROP TABLE ' + table)
            db.execute('PRAGMA user_version=2')
        db.close()  # sqlite3's with only commits the transaction; it does not close the connection
        self.library = Library(self.paths)
        self.assertEqual(self.library.db.execute('PRAGMA user_version').fetchone()[0], SCHEMA_VERSION)
        self.assertEqual(self.library.attributes(self.sid)['notes'], 'preserve')
        self.assertEqual(self.library.tracks(), {'tracks': []})
        self.assertEqual(self.library.session_sectors(self.sid, calculate=True)['status'], 'unconfigured')
        self.assertEqual((self.paths.root / self.row['original']).read_bytes(), b'original test recording')

    def test_layout_exclusions_and_identity_survive_reanalysis_restart_and_source_deletion(self):
        detail = self.create()
        cid, vid = detail['configuration']['id'], detail['version']['id']
        self.library.update_session_sectors(self.sid, {'excluded_lap_ids': [self.sid + ':1']})
        renamed = self.library.rename_track_configuration(cid, {'name': 'Short', 'track_name': 'Renamed'})
        self.assertEqual(renamed['configuration']['id'], cid)
        self.publish()
        self.library.close()
        self.library = Library(self.paths)
        actual = self.library.session_sectors(self.sid, calculate=True)
        self.assertEqual(actual['excluded_lap_ids'], [self.sid + ':1'])
        self.assertEqual(actual['configuration']['track_name'], 'Renamed')
        self.assertEqual(actual['version']['id'], vid)
        self.assertEqual(actual['summary']['best_lap_ms'], 21000)
        self.library.delete_session(self.sid)
        self.assertEqual(self.library.track_configuration(cid)['version']['id'], vid)
        self.assertEqual(self.library.db.execute('SELECT count(*) FROM sector_cache').fetchone()[0], 0)
        self.assertEqual(self.library.db.execute('SELECT count(*) FROM session_sector_settings').fetchone()[0], 0)

    def test_one_track_has_independent_configurations_and_directions(self):
        first = self.create()
        second = self.create(track_name=None, track_id=first['configuration']['track_id'],
                             name='Reverse', direction='counterclockwise', session_id=None)
        self.assertNotEqual(first['configuration']['id'], second['configuration']['id'])
        self.assertNotEqual(first['version']['id'], second['version']['id'])
        self.assertEqual(len(self.library.tracks()['tracks']), 1)
        self.assertEqual(len(self.library.tracks()['tracks'][0]['configurations']), 2)
        self.assertEqual(self.library.session_sectors(self.sid, calculate=True)['configuration_id'], first['configuration']['id'])

    def test_exclusions_reuse_cached_geometry_and_keep_official_best(self):
        self.create()
        before = self.library.session_sectors(self.sid, calculate=True)
        self.assertEqual(before['summary']['theoretical_best_ms'], 20000)
        with patch('app_core.sectors.calculate_laps', side_effect=AssertionError('selection must reuse GPS result')):
            after = self.library.update_session_sectors(self.sid, {'excluded_lap_ids': [self.sid + ':1']})
        self.assertEqual(after['summary']['best_lap_ms'], 21000)
        self.assertEqual(after['summary']['official_best_ms'], 20000)
        self.assertNotIn(self.sid + ':1', after['summary']['active_lap_ids'])
        self.assertEqual(self.library.describe(self.library.row(self.sid))['sector_binding']['excluded_lap_ids'], [self.sid + ':1'])

    def test_versions_are_immutable_and_pinning_is_explicit(self):
        first = self.create()
        second = self.save(first)
        actual = self.library.session_sectors(self.sid, calculate=True)
        self.assertEqual(actual['version']['id'], second['version']['id'])
        self.assertEqual(second['version']['number'], 2)
        pinned = self.library.update_session_sectors(self.sid, {'version_id': first['version']['id']})
        self.assertEqual(pinned['version'], first['version'])
        with self.assertRaises(ValueError):
            self.save(first)
        with self.assertRaises(ValueError):
            self.library.save_sector_version(first['configuration']['id'], {
                'base_version_id': second['version']['id'], 'reference': {},
                'gates': second['version']['gates'], 'sector_names': second['version']['sector_names']})
        current = self.library.update_session_sectors(self.sid, {'version_id': None})
        self.assertEqual(current['version']['id'], second['version']['id'])

    def test_invalid_selection_is_atomic_and_cross_configuration_version_rejected(self):
        first = self.create()
        other = self.create(track_name='Other track', session_id=None)
        for patch_value in [{'excluded_lap_ids': ['0' * 64 + ':1']}, {'excluded_lap_ids': None},
                            {'version_id': other['version']['id']}, {'configuration_id': []},
                            {'configuration_id': None, 'version_id': first['version']['id']}]:
            with self.subTest(patch=patch_value), self.assertRaises((ValueError, KeyError)):
                self.library.update_session_sectors(self.sid, patch_value)
            self.assertEqual(self.library.sector_binding(self.sid)['configuration_id'], first['configuration']['id'])

    def test_invalid_creation_never_leaves_orphan_track_or_configuration(self):
        draft = self.library.sector_reference(self.sid)
        body = {key: draft[key] for key in ('reference', 'gates', 'sector_names')}
        body.update(track_name='New track', name='Main', direction='clockwise', session_id=self.sid)
        for change in [{'track_name': None, 'track_id': ['wrong']}, {'direction': []},
                       {'session_id': []}, {'session_id': ''}, {'track_name': ' '},
                       {'gates': []}, {'sector_names': [None, 'S2', 'S3']},
                       {'session_id': '0' * 64}]:
            with self.subTest(change=change), self.assertRaises((ValueError, KeyError)):
                self.library.create_track_configuration({**body, **change})
            self.assertEqual(self.library.tracks(), {'tracks': []})
            self.assertIsNone(self.library.sector_binding(self.sid))

    def test_named_sector_sources_keep_the_saved_names(self):
        self.create(sector_names=['Straight', 'Hairpin', 'Finish'])
        summary = self.library.session_sectors(self.sid, calculate=True)['summary']
        self.assertEqual([source['name'] for source in summary['sources']], ['Straight', 'Hairpin', 'Finish'])

    def test_missing_raw_gps_has_explicit_status_without_fake_sector_values(self):
        self.create()
        (self.library.derived(self.sid) / 'gps.parquet').unlink()
        result = self.library.session_sectors(self.sid, calculate=True)
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['reason'], 'raw_gps_unavailable')
        self.assertIsNone(result['summary'])
        self.assertEqual(result['laps'], [])

    def test_slow_old_calculation_cannot_return_or_cache_as_new_version(self):
        from app_core.sectors import calculate_laps
        first = self.create()
        started, resume = threading.Event(), threading.Event()
        calls, responses, failures = [], [], []
        def delayed(*args):
            calls.append(args[2]['id'])
            result = calculate_laps(*args)
            if len(calls) == 1:
                started.set()
                if not resume.wait(5):
                    raise AssertionError('test did not release old calculation')
            return result
        def run():
            try:
                responses.append(self.library.session_sectors(self.sid, calculate=True))
            except Exception as exc:
                failures.append(exc)
        with patch('app_core.sectors.calculate_laps', side_effect=delayed):
            worker = threading.Thread(target=run)
            worker.start()
            self.assertTrue(started.wait(5))
            second = self.save(first)
            resume.set()
            worker.join(10)
        self.assertFalse(worker.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(calls, [first['version']['id'], second['version']['id']])
        self.assertEqual(responses[0]['version']['id'], second['version']['id'])
        self.assertEqual([row[0] for row in self.library.db.execute('SELECT version_id FROM sector_cache')], [second['version']['id']])

    def test_read_and_binding_do_not_calculate_and_new_version_requires_job(self):
        first = self.create()
        with patch('app_core.sectors.calculate_laps', side_effect=AssertionError('read must not calculate')):
            self.assertEqual(self.library.session_sectors(self.sid)['status'], 'pending')
            self.assertEqual(self.library.update_session_sectors(self.sid, {'version_id': None})['status'], 'pending')
        updates = []
        result = self.library.recalculate_sectors(self.sid, Cancellation(),
            lambda progress, message, **details: updates.append((progress, details)))
        self.assertEqual(result['version_id'], first['version']['id'])
        self.assertEqual([d['completed_laps'] for _, d in updates if d.get('total_laps') == 3], [0, 1, 2, 3])
        self.assertEqual(self.library.session_sectors(self.sid)['status'], 'ready')
        second = self.save(first)
        pending = self.library.session_sectors(self.sid)
        self.assertEqual(pending['version']['id'], second['version']['id'])
        self.assertEqual(pending['status'], 'pending')
        self.assertEqual(pending['laps'], [])
        self.assertIsNone(pending['summary'])

    def test_cancelled_calculation_does_not_publish_partial_cache(self):
        from app_core.jobs import Cancelled
        self.create()
        cancel = Cancellation()
        def update(progress, message, **details):
            if details.get('completed_laps') == 1:
                cancel.event.set()
        with self.assertRaises(Cancelled):
            self.library.recalculate_sectors(self.sid, cancel, update)
        self.assertEqual(self.library.session_sectors(self.sid)['status'], 'pending')
        self.assertEqual(self.library.db.execute('SELECT count(*) FROM sector_cache').fetchone()[0], 0)

    def test_recalculation_jobs_are_deduplicated_per_session(self):
        self.create()
        jobs = Jobs(self.library)
        started, resume = threading.Event(), threading.Event()
        def operation(cancel, update):
            started.set()
            self.assertTrue(resume.wait(5))
            return self.library.recalculate_sectors(self.sid, cancel, update)
        try:
            first = jobs.submit('sectors', operation, session_id=self.sid)
            self.assertTrue(started.wait(5))
            second = jobs.submit('sectors', operation, session_id=self.sid)
            self.assertEqual(first['id'], second['id'])
        finally:
            resume.set()
            jobs.close()

    def count(self, table):
        return self.library.db.execute('SELECT count(*) FROM ' + table).fetchone()[0]

    def test_duplicate_track_names_are_rejected_on_create_and_rename(self):
        first = self.create()
        with self.assertRaisesRegex(ValueError, 'уже есть'):
            self.create(track_name='  local   TRACK ', session_id=None)
        other = self.create(track_name='Other track', session_id=None)
        with self.assertRaisesRegex(ValueError, 'уже есть'):
            self.library.rename_track_configuration(other['configuration']['id'], {'track_name': 'LOCAL track'})
        # Renaming a track's own name with different case is not a duplicate.
        renamed = self.library.rename_track_configuration(first['configuration']['id'], {'track_name': 'LOCAL TRACK'})
        self.assertEqual(renamed['configuration']['track_name'], 'LOCAL TRACK')
        self.assertEqual(len(self.library.tracks()['tracks']), 2)

    def test_move_configuration_keeps_bindings_and_drops_empty_track(self):
        target = self.create(track_name='Target', name='Main', session_id=None)
        moved = self.create(track_name='Duplicate', name='Reverse')
        result = self.library.move_track_configuration(moved['configuration']['id'],
                                                      {'track_id': target['configuration']['track_id']})
        self.assertEqual(result['configuration']['track_id'], target['configuration']['track_id'])
        self.assertEqual(result['version']['id'], moved['version']['id'])
        self.assertEqual([track['name'] for track in self.library.tracks()['tracks']], ['Target'])
        self.assertEqual(self.library.sector_binding(self.sid)['configuration_id'], moved['configuration']['id'])
        clash = self.create(track_name='Third', name='main', session_id=None)
        with self.assertRaisesRegex(ValueError, 'уже есть конфигурация'):
            self.library.move_track_configuration(clash['configuration']['id'],
                                                  {'track_id': target['configuration']['track_id']})
        for body in [{}, {'track_id': 'x'}, {'track_id': target['configuration']['track_id'], 'extra': 1}]:
            with self.subTest(body=body), self.assertRaises(ValueError):
                self.library.move_track_configuration(clash['configuration']['id'], body)
        with self.assertRaises(KeyError):
            self.library.move_track_configuration(clash['configuration']['id'], {'track_id': '0' * 32})
        self.assertEqual(len(self.library.tracks()['tracks']), 2)

    def test_merge_rebinds_sessions_to_target_current_version_and_drops_source(self):
        source = self.create(track_name='RIM Kart old')
        pinned = self.save(source)
        self.library.update_session_sectors(self.sid, {'version_id': pinned['version']['id'],
                                                       'excluded_lap_ids': [self.sid + ':2']})
        self.assertEqual(self.library.session_sectors(self.sid, calculate=True)['status'], 'ready')
        self.assertEqual(self.count('sector_cache'), 1)
        target = self.create(track_name='RIM Kart', session_id=None)
        result = self.library.merge_track_configuration(source['configuration']['id'],
                                                       {'target_id': target['configuration']['id']})
        self.assertEqual(result['configuration']['id'], target['configuration']['id'])
        self.assertEqual(result['merged_session_count'], 1)
        self.assertEqual(result['deleted_track_id'], source['configuration']['track_id'])
        self.assertEqual(result['configuration']['bound_session_count'], 1)
        binding = self.library.sector_binding(self.sid)
        self.assertEqual((binding['configuration_id'], binding['version_id']), (target['configuration']['id'], None))
        self.assertEqual(binding['excluded_lap_ids'], [self.sid + ':2'])
        self.assertEqual([track['name'] for track in self.library.tracks()['tracks']], ['RIM Kart'])
        self.assertEqual(self.count('sector_cache'), 0)
        self.assertEqual(self.count('sector_versions'), 1)
        self.assertEqual(self.count('sector_sets'), 1)
        self.assertEqual(self.library.session_sectors(self.sid)['status'], 'pending')
        with self.assertRaises(KeyError):
            self.library.track_configuration(source['configuration']['id'])

    def test_merge_refuses_incompatible_reference_and_changes_nothing(self):
        source = self.create()
        reference = source['version']['reference']
        reversed_reference = {**reference, 'points': reference['points'][::-1]}
        shifted = {**reference, 'origin': [reference['origin'][0] + .001, reference['origin'][1]]}
        for name, changed, reason in [('Reverse', reversed_reference, 'направление'),
                                      ('Shifted', shifted, 'старт/финиш')]:
            other = self.create(track_name=name, session_id=None, reference=changed)
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, reason):
                self.library.merge_track_configuration(source['configuration']['id'],
                                                      {'target_id': other['configuration']['id']})
            self.assertEqual(self.library.sector_binding(self.sid)['configuration_id'], source['configuration']['id'])
        with self.assertRaises(ValueError):
            self.library.merge_track_configuration(source['configuration']['id'],
                                                  {'target_id': source['configuration']['id']})
        with self.assertRaises(KeyError):
            self.library.merge_track_configuration(source['configuration']['id'], {'target_id': '0' * 32})
        self.assertEqual(len(self.library.tracks()['tracks']), 3)

    def test_delete_requires_explicit_unbind_and_cleans_versions_and_cache(self):
        bound = self.create()
        spare = self.create(track_name=None, track_id=bound['configuration']['track_id'], name='Spare',
                            session_id=None)
        self.library.session_sectors(self.sid, calculate=True)
        with self.assertRaisesRegex(ValueError, 'используется'):
            self.library.delete_track_configuration(bound['configuration']['id'], {})
        with self.assertRaises(ValueError):
            self.library.delete_track_configuration(bound['configuration']['id'], {'unbind_sessions': 'yes'})
        self.assertEqual(self.count('sector_cache'), 1)
        result = self.library.delete_track_configuration(spare['configuration']['id'], {})
        self.assertEqual((result['unbound_session_count'], result['deleted_track_id']), (0, None))
        self.library.update_session_sectors(self.sid, {'excluded_lap_ids': [self.sid + ':1']})
        result = self.library.delete_track_configuration(bound['configuration']['id'], {'unbind_sessions': True})
        self.assertEqual(result['unbound_session_count'], 1)
        self.assertEqual(result['deleted_track_id'], bound['configuration']['track_id'])
        self.assertEqual(self.library.tracks(), {'tracks': []})
        for table in ['sector_cache', 'sector_versions', 'sector_sets', 'track_configurations']:
            self.assertEqual(self.count(table), 0, table)
        binding = self.library.sector_binding(self.sid)
        self.assertEqual((binding['configuration_id'], binding['version_id']), (None, None))
        self.assertEqual(binding['excluded_lap_ids'], [self.sid + ':1'])
        self.assertEqual(self.library.session_sectors(self.sid, calculate=True)['status'], 'unconfigured')

    def test_http_track_and_session_endpoints(self):
        jobs = Jobs(self.library)
        api = API(self.library, jobs, AnalysisService(self.library), 'track-test-token')
        worker = threading.Thread(target=api.server.serve_forever)
        worker.start()
        def request(path, method='GET', body=None):
            conn = http.client.HTTPConnection('127.0.0.1', api.server.server_address[1], timeout=5)
            conn.request(method, '/api/v1/' + path, body=None if body is None else json.dumps(body),
                         headers={'Cookie': 'lapscope_session=track-test-token'})
            response = conn.getresponse()
            result = response.status, json.loads(response.read())
            conn.close()
            return result
        try:
            self.assertEqual(request('tracks'), (200, {'tracks': []}))
            status, draft = request('sessions/' + self.sid + '/sector-reference')
            self.assertEqual(status, 200)
            body = {key: draft[key] for key in ('reference', 'gates', 'sector_names')}
            body.update(track_name='HTTP', name='Main', direction='as_recorded', session_id=self.sid)
            status, detail = request('track-configurations', 'POST', body)
            self.assertEqual(status, 200, detail)
            cid = detail['configuration']['id']
            self.assertEqual(request('track-configurations/' + cid)[1]['version']['id'], detail['version']['id'])
            self.assertEqual(request('sessions/' + self.sid + '/sectors')[1]['status'], 'pending')
            status, queued = request('sessions/' + self.sid + '/sectors/recalculate', 'POST', {})
            self.assertEqual(status, 202)
            self.assertEqual(queued['job']['session_id'], self.sid)
            deadline = time.monotonic() + 5
            while True:
                job = request('jobs/' + queued['job']['id'])[1]
                if job['status'] not in ('queued', 'running'):
                    break
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.01)
            self.assertEqual(job['status'], 'completed', job)
            self.assertEqual(job['completed_laps'], 3)
            self.assertEqual(request('sessions/' + self.sid + '/sectors')[1]['summary']['active_count'], 3)
            status, result = request('sessions/' + self.sid + '/sectors', 'PUT', {'excluded_lap_ids': [self.sid + ':1']})
            self.assertEqual(status, 200)
            self.assertEqual(result['summary']['active_count'], 2)
            self.assertEqual(request('track-configurations/' + cid, 'PUT', {'name': 'Renamed'})[1]['configuration']['name'], 'Renamed')
            self.assertEqual(request('track-configurations/' + cid + '/versions', 'POST', {'base_version_id': 'old'})[0], 400)
            self.assertEqual(request('track-configurations', 'POST', {**body, 'session_id': []})[0], 400)
            self.assertEqual(request('track-configurations', 'POST', {**body, 'session_id': None})[0], 400)
            status, other = request('track-configurations', 'POST', {**body, 'track_name': 'Other', 'session_id': None})
            self.assertEqual(status, 200, other)
            oid = other['configuration']['id']
            status, moved = request('track-configurations/' + oid + '/move', 'POST',
                                    {'track_id': detail['configuration']['track_id']})
            self.assertEqual((status, moved['configuration']['track_id']), (200, detail['configuration']['track_id']))
            self.assertEqual(request('track-configurations/' + cid, 'DELETE', {})[0], 400)
            status, merged = request('track-configurations/' + cid + '/merge', 'POST', {'target_id': oid})
            self.assertEqual((status, merged['merged_session_count']), (200, 1), merged)
            self.assertEqual(request('track-configurations/' + cid)[0], 404)
            status, deleted = request('track-configurations/' + oid, 'DELETE', {'unbind_sessions': True})
            self.assertEqual((status, deleted['unbound_session_count']), (200, 1), deleted)
            self.assertEqual(request('tracks'), (200, {'tracks': []}))
        finally:
            api.server.shutdown()
            api.server.server_close()
            worker.join()
            jobs.close()


if __name__ == '__main__':
    unittest.main()
