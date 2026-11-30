"""Persistence and loopback boundary tests without hardware or the decoder."""
import http.client
import json
from pathlib import Path
import shutil
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

from app_backend.api import API
from app_core.analysis_service import AnalysisService
from app_core.jobs import Cancellation, Jobs
from app_core.library import Library
from app_core.paths import Paths


class LibraryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def test_copy_dedup_same_name_and_restart_settings(self):
        source = Path(self.tmp.name) / 'same.xrz'
        source.write_bytes(b'first recording')
        row, duplicate = self.library.ingest(source, Cancellation())
        self.assertFalse(duplicate)
        self.assertEqual((self.paths.root / row['original']).read_bytes(), source.read_bytes())
        self.library.state(row['id'], 'ready')
        again, duplicate = self.library.ingest(source, Cancellation())
        self.assertEqual(row['id'], again['id'])
        self.assertTrue(duplicate)
        source.write_bytes(b'different recording')
        other, _ = self.library.ingest(source, Cancellation())
        self.assertNotEqual(row['id'], other['id'])
        self.assertEqual((self.paths.root / row['original']).read_bytes(), b'first recording')
        self.library.settings({'offsets': {'session': {'east': 12, 'north': -8}}})
        self.library.close()
        self.library = Library(self.paths)
        self.assertEqual(self.library.settings()['offsets']['session']['east'], 12)

    def test_manifest_rejects_changed_source_and_preserves_sensor_policy(self):
        source = Path(self.tmp.name) / 'run.xrz'
        source.write_bytes(b'original')
        import hashlib
        manifest = {'original': {'sha256': hashlib.sha256(source.read_bytes()).hexdigest()}, 'sensors': {'rpm': False},
                    'listing': {'name': 'device.xrz', 'size': '8'}}
        source.with_name(source.name + '.json').write_text(json.dumps(manifest))
        row, _ = self.library.ingest(source, Cancellation())
        pending = self.library.describe(row)
        self.assertEqual((pending['status'], pending['source_size'], pending['listing']), ('imported', 8, manifest['listing']))
        saved = json.loads((self.paths.manifests / (row['id'] + '.json')).read_text())
        self.assertFalse(saved['sensors']['rpm'])
        source.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            self.library.ingest(source, Cancellation())
        self.assertEqual(len(self.library.sessions()), 1)

    def test_import_skips_only_inaccessible_optional_manifest(self):
        import errno
        source = Path(self.tmp.name) / 'downloads' / 'selected.xrz'
        source.parent.mkdir()
        source = source.resolve()
        source.write_bytes(b'selected original')
        sidecar = source.parent.parent / (source.name + '.json')
        sidecar.write_text('{"not": "readable"}')
        original_stat, original_read = Path.is_file, Path.read_text
        for operation in ('stat', 'read'):
            with self.subTest(operation=operation):
                def is_file(path):
                    if path == sidecar and operation == 'stat':
                        raise PermissionError(errno.EPERM, 'Operation not permitted', str(path))
                    return original_stat(path)
                def read_text(path, *args, **kwargs):
                    if path == sidecar and operation == 'read':
                        raise PermissionError(errno.EACCES, 'Permission denied', str(path))
                    return original_read(path, *args, **kwargs)
                with patch.object(Path, 'is_file', is_file), patch.object(Path, 'read_text', read_text):
                    row, _ = self.library.ingest(source, Cancellation())
                self.assertEqual((self.paths.root / row['original']).read_bytes(), source.read_bytes())
                self.assertEqual(json.loads((self.paths.manifests / (row['id'] + '.json')).read_text()), {})
                self.assertEqual(list(self.paths.staging.iterdir()), [])
        # The same sidecar being readable must not be ignored as optional.
        sidecar.write_text('{')
        with self.assertRaises(json.JSONDecodeError):
            self.library.ingest(source, Cancellation())
        sidecar.write_text('{"original": {"sha256": "wrong"}}')
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            self.library.ingest(source, Cancellation())
        self.assertEqual(list(self.paths.staging.iterdir()), [])

    def test_inaccessible_manifest_does_not_hide_accessible_parent_manifest(self):
        import hashlib
        source = Path(self.tmp.name) / 'downloads' / 'selected.xrz'
        source.parent.mkdir()
        source = source.resolve()
        source.write_bytes(b'original')
        sibling = source.with_name(source.name + '.json')
        sibling.write_text('{}')
        manifest = {'original': {'sha256': hashlib.sha256(source.read_bytes()).hexdigest()},
                    'listing': {'track_name': 'From accessible parent'}}
        parent = source.parent.parent / (source.name + '.json')
        parent.write_text(json.dumps(manifest))
        original_read = Path.read_text
        def read_text(path, *args, **kwargs):
            if path == sibling:
                raise PermissionError('denied sibling')
            return original_read(path, *args, **kwargs)
        with patch.object(Path, 'read_text', read_text):
            row, _ = self.library.ingest(source, Cancellation())
        self.assertEqual(json.loads((self.paths.manifests / (row['id'] + '.json')).read_text()), manifest)

    def test_device_worker_reports_only_complete_transfers(self):
        from app_core.device_service import execute
        stage = self.paths.staging
        progress = stage / 'download-progress.json'
        names = ['a_1.xrz', 'a_1.xrz', 'a_2.xrz']
        snapshots = []

        def transfer(command, stream, expected_size, on_bytes):
            snapshot = json.loads(progress.read_text())
            self.assertEqual(Path(snapshot.pop('directory')), Path(stream.name).parent)
            snapshots.append({key: snapshot[key] for key in ('downloaded', 'total')})
            if len(snapshots) == 2:
                raise ConnectionError('device disconnected')
            stream.write(b'ok')
            return {'bytes': 2}

        with patch('app_core.device_service.Client') as client:
            connection = client.return_value.__enter__.return_value
            connection.sessions.return_value = [{'name': name, 'size':'2'} for name in set(names)]
            connection.transfer.side_effect = transfer
            with self.assertRaises(ConnectionError):
                execute({'kind':'download', 'stage':str(stage), 'names':names, 'host':'192.168.0.1'})
        # The downloaded counter grows only for fully verified recordings.
        self.assertEqual(snapshots, [{'downloaded': 0, 'total': 2}, {'downloaded': 1, 'total': 2}])
        self.assertEqual(json.loads(progress.read_text())['downloaded'], 1)

    def test_device_worker_reports_bytes_of_current_recording(self):
        from app_core.device_service import execute
        stage = self.paths.staging
        progress = stage / 'download-progress.json'
        rows = [{'name': 'a_1.xrz', 'size': '300000'}, {'name': 'a_2.hrz', 'size': '100'}]
        snapshots = []
        clock = [0.0]

        def transfer(command, stream, expected_size, on_bytes):
            # Like the real Client.transfer: a header, then blocks with confirmed offsets.
            on_bytes(0, expected_size)
            snapshots.append(json.loads(progress.read_text()))
            for offset in range(0, expected_size, 65472):
                block = min(65472, expected_size - offset)
                stream.write(b'x' * block)
                clock[0] += .3  # Each block "takes" longer than the snapshot write threshold.
                on_bytes(offset + block, expected_size)
                snapshots.append(json.loads(progress.read_text()))
            return {'bytes': expected_size}

        with patch('app_core.device_service.Client') as client, \
                patch('app_core.device_service.time.monotonic', side_effect=lambda: clock[0]):
            connection = client.return_value.__enter__.return_value
            connection.sessions.return_value = rows
            connection.transfer.side_effect = transfer
            result = execute({'kind': 'download', 'stage': str(stage), 'names': ['a_1.xrz', 'a_2.hrz'],
                              'host': '192.168.0.1'})
        self.assertEqual(len(result['paths']), 2)
        first = [s for s in snapshots if s['current'] == 'a_1.xrz']
        self.assertEqual([s['current_bytes'] for s in first], [0, 65472, 130944, 196416, 261888, 300000])
        self.assertTrue(all(s['downloaded'] == 0 and s['total'] == 2 and s['current_size'] == 300000
                            and s['bytes_total'] == 300100 for s in first))
        second = [s for s in snapshots if s['current'] == 'a_2.hrz']
        self.assertEqual([(s['downloaded'], s['current_bytes'], s['bytes_done']) for s in second],
                         [(1, 0, 300000), (1, 100, 300100)])
        final = json.loads(progress.read_text())
        self.assertEqual((final['downloaded'], final['bytes_done']), (2, 300100))

    def test_device_analysis_starts_before_last_transfer_and_reuses_duplicate(self):
        service = AnalysisService(self.library)
        analyzing = threading.Event()
        counts = []

        def worker(request, cancel, on_progress=None, stage=None):
            if request['kind'] == 'analyze':
                parser_stage = self.paths.staging / 'decoder'
                output = parser_stage / 'analysis'
                output.mkdir(parents=True)
                analyzing.set()
                return {'output': str(output), 'summary': {}}, parser_stage
            directory = stage / 'device' / 'run' / 'downloads'
            directory.mkdir(parents=True)
            for index, name in enumerate(['a.xrz', 'b.xrz'], 1):
                (directory / name).write_bytes(b'same recording')
                on_progress({'directory': str(directory), 'downloaded': index, 'total': 2})
                self.assertTrue(analyzing.wait(2), 'first recording must start analysis during transfer')
            return {'paths': [str(directory / name) for name in ('a.xrz', 'b.xrz')]}, stage

        with patch.object(service, 'worker', side_effect=worker):
            result = service.device('download', {'names': ['a.xrz', 'a.xrz', 'b.xrz']}, Cancellation(),
                                    lambda progress, message, stage=None, **details: counts.append(details))
        self.assertIn({'downloaded': 1, 'total': 2}, counts)
        self.assertIn({'downloaded': 2, 'total': 2}, counts)
        self.assertTrue(result['sessions'][1]['duplicate'])
        self.assertEqual(result['errors'], [])
        self.assertEqual(len(self.library.sessions()), 1)
        self.assertFalse(list(self.paths.staging.iterdir()))

    def test_interrupted_delete_restores_indexed_original(self):
        source = Path(self.tmp.name) / 'recording.xrz'
        source.write_bytes(b'original')
        row, _ = self.library.ingest(source, Cancellation())
        stage = self.paths.staging / ('delete-' + row['id'])
        stage.mkdir()
        folder = self.paths.originals / row['id']
        folder.rename(stage / 'originals')
        self.library.close()
        self.library = Library(self.paths)
        self.assertEqual((folder / source.name).read_bytes(), source.read_bytes())
        self.assertFalse(stage.exists())

    def test_recovery_marks_jobs_interrupted(self):
        self.library.save_job({'id': 'one', 'status': 'running'})
        self.library.close()
        self.library = Library(self.paths)
        self.assertEqual(self.library.jobs()[0]['status'], 'interrupted')

    def test_newer_schema_is_never_downgraded(self):
        self.library.db.execute('PRAGMA user_version=9')
        self.library.db.commit()
        with self.assertRaisesRegex(RuntimeError, 'новой версией'):
            Library(self.paths)
        self.assertEqual(self.library.db.execute('PRAGMA user_version').fetchone()[0], 9)

    def test_failed_reanalysis_keeps_old_result_and_rpm_policy(self):
        source = Path(self.tmp.name) / 'original.xrz'
        source.write_bytes(b'original')
        row, _ = self.library.ingest(source, Cancellation())
        output = self.paths.staging / 'ready'
        output.mkdir()
        (output / 'marker').write_text('previous successful analysis')
        self.library.publish(row['id'], output, {'rpm': {'enabled': False}})
        before = self.library.row(row['id'])
        service = AnalysisService(self.library)
        with patch.object(service, 'worker', side_effect=RuntimeError('parser crashed')):
            with self.assertRaisesRegex(RuntimeError, 'parser crashed'):
                service.reanalyze(row['id'], True, Cancellation(), lambda *args, **details: None)
        after = self.library.row(row['id'])
        self.assertEqual(after['status'], 'ready')
        self.assertEqual(after['derived'], before['derived'])
        self.assertEqual(after['summary'], before['summary'])
        self.assertEqual(json.loads((self.paths.manifests / (row['id'] + '.json')).read_text()), {})
        self.assertEqual((self.library.derived(row['id']) / 'marker').read_text(), 'previous successful analysis')

    def test_jobs_cancel_running_and_queued(self):
        jobs = Jobs(self.library)
        entered = threading.Event()
        def run(cancel, update):
            entered.set()
            while True:
                cancel.check()
                time.sleep(.01)
        first = jobs.submit('test', run)
        self.assertTrue(entered.wait(1))
        second = jobs.submit('test', run)
        jobs.cancel(first['id'])
        jobs.cancel(second['id'])
        jobs.close()
        self.assertTrue(all(job['status'] == 'cancelled' for job in self.library.jobs()))


class APITests(unittest.TestCase):
    def setUp(self):
        LibraryTests.setUp(self)
        self.jobs = Jobs(self.library)
        with patch('socket.getfqdn', side_effect=AssertionError('Loopback startup must not resolve DNS')):
            self.api = API(self.library, self.jobs, AnalysisService(self.library), 'x' * 64)
        self.thread = threading.Thread(target=self.api.server.serve_forever)
        self.thread.start()
        self.port = self.api.server.server_address[1]

    def tearDown(self):
        self.api.server.shutdown()
        self.api.server.server_close()
        self.thread.join()
        self.jobs.close()
        LibraryTests.tearDown(self)

    def request(self, path, method='GET', headers=None, body=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
        conn.request(method, path, body=body, headers=headers or {})
        reply = conn.getresponse()
        result = reply.status, reply.read()
        conn.close()
        return result

    def test_community_upgrade_required_reaches_the_web_with_code_and_details(self):
        from app_core.community_auth import CommunityError
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        self.api.community = Mock()
        self.api.community.route.side_effect = CommunityError('Нужно обновить Phasta.', 426, code='upgrade_required',
                                                              details={'min_version': '0.4.0', 'update_url': 'https://apps.apple.com/app/id1'})
        status, body = self.request('/api/v1/community/tracks', headers=cookie)
        self.assertEqual(status, 426)
        self.assertEqual(json.loads(body), {'error': {'code': 'upgrade_required', 'message': 'Нужно обновить Phasta.',
                                                      'min_version': '0.4.0', 'update_url': 'https://apps.apple.com/app/id1'}})
        self.api.community.route.side_effect = CommunityError('Сервис обмена недоступен.')
        status, body = self.request('/api/v1/community/tracks', headers=cookie)
        self.assertEqual((status, json.loads(body)['error']['code']), (503, 'community_error'))

    def test_common_start_source_is_authenticated_and_read_only(self):
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        sid = 'a' * 64
        path = '/api/v1/sessions/' + sid + '/common-start-source'
        with patch.object(self.library, 'common_start_source', return_value={'version': 1, 'gps': {}}) as source:
            self.assertEqual(self.request(path)[0], 401)
            source.assert_not_called()
            status, body = self.request(path, headers=cookie)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body), {'version': 1, 'gps': {}})
            source.assert_called_once_with(sid)
        with patch.object(self.library, 'common_start_source', side_effect=FileNotFoundError('GPS unavailable')):
            self.assertEqual(self.request(path, headers=cookie)[0], 404)
        self.assertEqual(self.library.sessions(), [])

    def test_deleting_one_session_removes_local_files_and_allows_reimport(self):
        source = Path(self.tmp.name) / 'recording.xrz'
        source.write_bytes(b'original')
        row, _ = self.library.ingest(source, Cancellation())
        session_id = row['id']
        self.library.attributes(session_id, {'notes': 'one session only'})
        (self.paths.derived / session_id).mkdir()
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        url = '/api/v1/sessions/' + session_id
        self.assertEqual(self.request(url, 'DELETE')[0], 401)
        self.library.state(session_id, 'analyzing')
        self.assertEqual(self.request(url, 'DELETE', cookie)[0], 400)
        self.library.state(session_id, 'ready')
        self.assertEqual(self.request(url, 'DELETE', cookie)[0], 200)
        self.assertEqual(self.request(url, headers=cookie)[0], 404)
        for path in (self.paths.originals / session_id, self.paths.derived / session_id,
                     self.paths.manifests / (session_id + '.json')):
            self.assertFalse(path.exists())
        restored, duplicate = self.library.ingest(source, Cancellation())
        self.assertEqual(restored['id'], session_id)
        self.assertFalse(duplicate)
        self.assertFalse(self.library.attributes(session_id)['notes'])

    def test_demo_session_installs_prepared_analysis_without_worker(self):
        from app_core import demo_session
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        with patch('app_core.demo_session.demo_root', return_value=Path(self.tmp.name) / 'missing'):
            self.assertEqual(self.request('/api/v1/demo', 'POST', cookie, '{}')[0], 404)
        with patch.object(self.api.service, 'worker', side_effect=AssertionError('The demo does not run analysis')):
            status, body = self.request('/api/v1/demo', 'POST', cookie, '{}')
            self.assertEqual(status, 200, body)
            session = json.loads(body)['session']
            again = json.loads(self.request('/api/v1/demo', 'POST', cookie, '{}')[1])['session']
        self.assertEqual(again['id'], session['id'])
        self.assertEqual(session['status'], 'ready')
        self.assertEqual(session['driver_display'], 'Demo')
        self.assertEqual(session['event_display'], 'Demo session')
        kart = next(entry for entry in self.library.catalogs()['karts'] if entry['id'] == session['attributes']['kart_id'])
        self.assertEqual((kart['name'], session['attributes']['kart_type']), ('RM Senior', 'sport'))
        tire = next(entry for entry in self.library.catalogs()['tires'] if entry['id'] == session['attributes']['tire_id'])
        self.assertEqual(tire['name'], 'LeCont')
        self.assertEqual(len(self.library.catalogs()['karts']), 1)
        laps = json.loads(self.request('/api/v1/sessions/' + session['id'] + '/laps', headers=cookie)[1])['laps']
        self.assertEqual(len(laps), session['lap_count'])
        full = next(lap for lap in laps if lap['type'] == 'full')
        self.assertTrue(self.library.sample(full['id'])['time_ms'])
        summary = json.loads(self.library.row(session['id'])['summary'])
        self.assertEqual(Path(summary['source']), self.paths.originals / session['id'] / demo_session.DEMO_RECORDING)
        self.assertTrue((self.paths.originals / session['id'] / demo_session.DEMO_RECORDING).is_file())
        self.assertEqual(list(self.paths.staging.iterdir()), [])
        self.assertEqual(self.request('/api/v1/sessions/' + session['id'], 'DELETE', cookie)[0], 200)
        self.assertEqual(json.loads(self.request('/api/v1/demo', 'POST', cookie, '{}')[1])['session']['id'], session['id'])

    def test_demo_preview_describes_package_without_installing(self):
        from app_core import demo_session
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        self.assertEqual(self.request('/api/v1/demo')[0], 401)
        with patch('app_core.demo_session.demo_root', return_value=Path(self.tmp.name) / 'missing'):
            self.assertEqual(self.request('/api/v1/demo', headers=cookie)[0], 404)
        status, body = self.request('/api/v1/demo', headers=cookie)
        self.assertEqual(status, 200, body)
        info = json.loads(body)
        self.assertEqual(set(info), {'available', 'track_name', 'lap_count', 'best_lap', 'outline'})
        self.assertEqual((info['available'], info['track_name'], info['lap_count'], info['best_lap']),
                         (True, 'RIM Kart', 13, '0:54.878'))
        self.assertGreaterEqual(len(info['outline']), 2)
        self.assertTrue(all(len(point) == 2 and all(0 <= value <= 1 for value in point) for point in info['outline']))
        # The preview adds nothing to the library.
        self.assertEqual(self.library.sessions(), [])
        # The outline in the package matches the one the library draws for an installed demo session.
        session = demo_session.install(self.library)
        self.assertEqual(session['track_outline'], info['outline'])
        # A package without an outline (old format) gives a demo row without a thumbnail, but the preview is available.
        package = Path(self.tmp.name) / 'demo-no-outline'
        shutil.copytree(demo_session.demo_root(), package)
        manifest = json.loads((package / demo_session.DEMO_MANIFEST).read_text())
        manifest.pop('outline')
        (package / demo_session.DEMO_MANIFEST).write_text(json.dumps(manifest))
        with patch('app_core.demo_session.demo_root', return_value=package):
            self.assertEqual(json.loads(self.request('/api/v1/demo', headers=cookie)[1])['outline'], [])

    def test_demo_package_rejects_mismatched_recording(self):
        from app_core import demo_session
        package = Path(self.tmp.name) / 'demo'
        shutil.copytree(demo_session.demo_root(), package)
        (package / demo_session.DEMO_RECORDING).write_bytes(b'other recording')
        with patch('app_core.demo_session.demo_root', return_value=package), self.assertRaises(ValueError):
            demo_session.install(self.library)
        self.assertEqual(self.library.sessions(), [])
        self.assertEqual(list(self.paths.originals.iterdir()), [])
        self.assertEqual(list(self.paths.derived.iterdir()), [])

    def demo_sectors_ready(self, session_id):
        result = self.library.session_sectors(session_id)
        self.assertEqual(result['status'], 'ready')
        return result

    def test_demo_session_opens_with_prepared_sectors(self):
        from app_core import demo_session
        manifest = json.loads((demo_session.demo_root() / demo_session.DEMO_MANIFEST).read_text())
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        with patch('app_core.sectors.calculate_laps', side_effect=AssertionError('The demo does not recalculate sectors')), \
                patch.object(self.api.jobs, 'submit', side_effect=AssertionError('The demo does not start jobs')):
            session = json.loads(self.request('/api/v1/demo', 'POST', cookie, '{}')[1])['session']
            result = self.demo_sectors_ready(session['id'])
            status, body = self.request('/api/v1/sessions/' + session['id'] + '/sectors', headers=cookie)
            self.assertEqual((status, json.loads(body)['status']), (200, 'ready'))
        configuration, version = result['configuration'], result['version']
        self.assertEqual((configuration['track_name'], configuration['name'], configuration['direction']),
                         ('RIM Kart', 'Demo', 'as_recorded'))
        self.assertEqual(session['sector_binding']['configuration_id'], configuration['id'])
        self.assertEqual([gate['position_m'] for gate in version['gates']], [465., 890.])
        self.assertEqual(version['sector_names'], ['S1', 'S2', 'S3'])
        self.assertEqual(version['reference']['length_m'], manifest['sectors']['length_m'])
        eligible = [lap for lap in result['laps'] if lap['eligible']]
        # Not every full lap is suitable for sectors (in the demo recording lap 2 is a GPS jump).
        self.assertEqual(len(eligible), sum(1 for item in manifest['sectors']['results'] if item['eligible']))
        self.assertEqual(len(eligible), 10)
        for lap in eligible:
            self.assertEqual(sum(lap['sector_ms']), lap['duration_ms'])
        best = next(lap for lap in eligible if lap['lap'] == 9)
        self.assertEqual(best['duration_ms'], 54878)
        self.assertEqual(result['summary']['theoretical_best_ms'], sum(item['sector_ms'] for item in result['summary']['sources']))
        self.assertEqual(result['summary']['theoretical_best_ms'], 54738)
        # Repeating, as well as deleting and reinstalling, does not multiply tracks and configurations.
        with patch('app_core.sectors.calculate_laps', side_effect=AssertionError('The demo does not recalculate sectors')):
            self.assertEqual(json.loads(self.request('/api/v1/demo', 'POST', cookie, '{}')[1])['session']['id'], session['id'])
            self.assertEqual(self.request('/api/v1/sessions/' + session['id'], 'DELETE', cookie)[0], 200)
            again = demo_session.install(self.library, 'ru')
            self.assertEqual(self.demo_sectors_ready(again['id'])['configuration']['id'], configuration['id'])
        tracks = self.library.tracks()['tracks']
        self.assertEqual([(len(tracks), len(tracks[0]['configurations']))], [(1, 1)])
        # Mini layout outline for the track list: three sectors in a row, coordinates in the 0..1 square.
        preview = tracks[0]['configurations'][0]['preview']
        self.assertEqual(preview['sector_names'], ['S1', 'S2', 'S3'])
        self.assertEqual(len(preview['sectors']), 3)
        for first, second in zip(preview['sectors'], preview['sectors'][1:]):
            self.assertEqual(first[-1], second[0])
        points = [point for sector in preview['sectors'] for point in sector]
        self.assertTrue(all(0 <= value <= 1 for point in points for value in point))
        self.assertLessEqual(len(points), 110)
        self.assertEqual(tracks[0]['configurations'][0]['bound_session_count'], 1)
        # The user's own choice (here, unlinking) is not overridden by a reinstall.
        self.library.update_session_sectors(again['id'], {'configuration_id': None})
        demo_session.install(self.library)
        self.assertEqual(self.library.session_sectors(again['id'])['status'], 'unconfigured')

    def test_configuration_recalculate_queues_sessions_following_current_version(self):
        from app_core import demo_session
        session = demo_session.install(self.library)
        configuration = self.library.tracks()['tracks'][0]['configurations'][0]
        self.assertEqual(self.library.following_sessions(configuration['id']), [session['id']])
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        submitted = []
        with patch.object(self.api.jobs, 'submit', side_effect=lambda kind, operation, session_id=None:
                          submitted.append((kind, session_id)) or {'id': 'j' + str(len(submitted)), 'kind': kind, 'session_id': session_id}):
            status, raw = self.request('/api/v1/track-configurations/' + configuration['id'] + '/recalculate', 'POST', cookie, '{}')
            self.assertEqual(status, 202, raw)
            self.assertEqual(submitted, [('sectors', session['id'])])
            self.assertEqual(len(json.loads(raw)['jobs']), 1)
            # A pinned version is not "follows current": such sessions are not recalculated.
            version = self.library.track_configuration(configuration['id'])['version']
            self.library.update_session_sectors(session['id'], {'configuration_id': configuration['id'], 'version_id': version['id']})
            self.assertEqual(self.library.following_sessions(configuration['id']), [])
            self.assertEqual(self.request('/api/v1/track-configurations/' + configuration['id'] + '/recalculate', 'POST', cookie, '{"x":1}')[0], 400)
        self.assertEqual(len(submitted), 1)

    def test_braking_markers_follow_best_compatible_lap_of_the_track(self):
        from app_core import demo_session
        demo_session.install(self.library)
        configuration = self.library.tracks()['tracks'][0]['configurations'][0]
        reference = self.library.track_configuration(configuration['id'])['version']['reference']
        body = {'origin': reference['origin'], 'points': reference['points']}
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        status, raw = self.request('/api/v1/tracks/braking-markers', 'POST', cookie, json.dumps({'track_name': ' rim  KART ', 'reference': body}))
        self.assertEqual(status, 200, raw)
        result = json.loads(raw)
        # The best full demo lap and its braking events: along the lap, on the reference line.
        self.assertEqual((result['lap']['lap'], result['lap']['time']), (9, '0:54.878'))
        positions = [marker['position_m'] for marker in result['markers']]
        self.assertGreaterEqual(len(positions), 5)
        self.assertEqual(positions, sorted(positions))
        self.assertTrue(all(0 <= value <= reference['length_m'] for value in positions))
        # A different track name and the reverse reference-line direction give no markers rather than foreign points.
        self.assertEqual(self.library.braking_markers({'track_name': 'Pomposa K2', 'reference': body}), {'lap': None, 'markers': []})
        reverse = {'origin': reference['origin'], 'points': reference['points'][::-1]}
        self.assertEqual(self.library.braking_markers({'track_name': 'RIM Kart', 'reference': reverse}), {'lap': None, 'markers': []})
        with self.assertRaises(ValueError):
            self.library.braking_markers({'track_name': 'RIM Kart', 'reference': body, 'extra': 1})

    def test_viewer_and_export_use_cached_sector_crossings_and_drop_stale_layout(self):
        from app_core import demo_session
        session = demo_session.install(self.library, 'en')
        sid = session['id']
        with patch('app_core.sectors.calculate_laps', side_effect=AssertionError('Read must not calculate GPS')):
            sectors = self.library.session_sectors(sid)
            metadata = self.library.metadata(sid)
            payload = self.library.payload(sid)
            expected = {lap['lap_id']: lap for lap in sectors['laps'] if lap['eligible']}
            for data in (metadata, payload):
                for lap in data['laps']:
                    if lap['id'] not in expected:
                        self.assertNotIn('sector_boundaries_ms', lap)
                        continue
                    crossings = expected[lap['id']]['crossing_ms']
                    self.assertEqual(lap['sector_boundaries_ms'], [v - crossings[0] for v in crossings])
                    self.assertEqual(lap['sector_boundaries_ms'][-1], lap['duration_ms'])
                    self.assertEqual(lap['sector_names'], ['S1', 'S2', 'S3'])
            self.assertNotIn('time_ms', next(lap for lap in metadata['laps'] if lap['eligible']))
            self.assertIn('time_ms', next(lap for lap in payload['laps'] if lap['eligible']))
            self.library.update_session_sectors(sid, {'configuration_id': None, 'version_id': None})
            self.assertTrue(all('sector_boundaries_ms' not in lap for lap in self.library.metadata(sid)['laps']))

    def test_demo_sectors_keep_existing_same_named_track(self):
        from app_core import demo_session
        from app_core.sectors import default_gates
        manifest = json.loads((demo_session.demo_root() / demo_session.DEMO_MANIFEST).read_text())
        reference = manifest['sectors']['layout']['reference']
        own = self.library.create_track_configuration({
            'track_name': '  rim   KART ', 'name': 'Основная конфигурация', 'direction': 'clockwise',
            'reference': reference, 'gates': default_gates(reference), 'sector_names': ['A', 'B', 'C']})
        before = self.library.track_configuration(own['configuration']['id'])
        with patch('app_core.sectors.calculate_laps', side_effect=AssertionError('The demo does not recalculate sectors')):
            session = demo_session.install(self.library, 'ru')
            result = self.demo_sectors_ready(session['id'])
            demo_session.install(self.library, 'ru')
        self.assertEqual(self.library.track_configuration(own['configuration']['id']), before)
        tracks = self.library.tracks()['tracks']
        self.assertEqual(len(tracks), 1)
        self.assertEqual(tracks[0]['name'], 'rim KART')
        self.assertEqual(len(tracks[0]['configurations']), 2)
        self.assertEqual(result['configuration']['track_id'], own['configuration']['track_id'])
        self.assertNotEqual(result['configuration']['id'], own['configuration']['id'])
        self.assertEqual(result['configuration']['name'], 'Демо')
        self.assertEqual([gate['position_m'] for gate in result['version']['gates']], [465., 890.])

    def test_demo_sectors_recalculate_when_package_is_stale_or_layout_changed(self):
        from app_core import demo_session
        package = Path(self.tmp.name) / 'demo-old-algorithm'
        shutil.copytree(demo_session.demo_root(), package)
        manifest = json.loads((package / demo_session.DEMO_MANIFEST).read_text())
        stored = manifest['sectors']['results']
        manifest['sectors']['algorithm_version'] = 'old'
        manifest['sectors']['results'] = []
        (package / demo_session.DEMO_MANIFEST).write_text(json.dumps(manifest))
        with patch('app_core.demo_session.demo_root', return_value=package):
            session = demo_session.install(self.library)
        # A synchronous calculation by the current code matches the times in the build package.
        result = self.demo_sectors_ready(session['id'])
        self.assertEqual(result['laps'], stored)
        # The user changed the demo layout: a new install follows their version and calculates immediately.
        configuration = result['configuration']
        version = self.library.track_configuration(configuration['id'])['version']
        gates = [{'position_m': 400., 'width_m': 24., 'angle_deg': 0.}, {'position_m': 760., 'width_m': 24., 'angle_deg': 0.}]
        self.library.save_sector_version(configuration['id'], {'gates': gates, 'sector_names': version['sector_names'],
                                                               'base_version_id': version['id']})
        self.library.delete_session(session['id'])
        session = demo_session.install(self.library)
        result = self.demo_sectors_ready(session['id'])
        self.assertEqual([gate['position_m'] for gate in result['version']['gates']], [400., 760.])
        self.assertNotEqual([lap['sector_ms'] for lap in result['laps']], [lap['sector_ms'] for lap in stored])
        self.assertEqual(len(self.library.tracks()['tracks'][0]['configurations']), 1)

    def test_demo_install_leaves_nothing_when_sectors_fail(self):
        from app_core import demo_session
        package = Path(self.tmp.name) / 'demo-bad-sectors'
        shutil.copytree(demo_session.demo_root(), package)
        manifest = json.loads((package / demo_session.DEMO_MANIFEST).read_text())
        manifest['sectors']['layout']['gates'] = [{'position_m': 370.}, {'position_m': 375.}]
        (package / demo_session.DEMO_MANIFEST).write_text(json.dumps(manifest))
        with patch('app_core.demo_session.demo_root', return_value=package), self.assertRaises(ValueError):
            demo_session.install(self.library)
        self.assertEqual(self.library.sessions(), [])
        self.assertEqual(self.library.tracks()['tracks'], [])
        self.assertEqual(list(self.paths.originals.iterdir()), [])

    def test_bundled_demo_package_is_current_and_scrubbed(self):
        import hashlib
        from app_core import demo_session
        from app_core.paths import ANALYSIS_VERSION
        root = Path(__file__).resolve().parents[1]
        package = root / demo_session.DEMO_DIR
        manifest = json.loads((package / demo_session.DEMO_MANIFEST).read_text())
        self.assertEqual(manifest['analysis_version'], ANALYSIS_VERSION,
                         'Rebuild the demo: .venv/bin/python scripts/build-demo-session.py')
        from app_core.sectors import ALGORITHM_VERSION
        self.assertEqual(manifest['sectors']['algorithm_version'], ALGORITHM_VERSION,
                         'Rebuild the demo: .venv/bin/python scripts/build-demo-session.py')
        self.assertEqual([gate['position_m'] for gate in manifest['sectors']['layout']['gates']],
                         list(demo_session.DEMO_GATES_M))
        self.assertEqual(hashlib.sha256((package / manifest['recording']).read_bytes()).hexdigest(), manifest['sha256'])
        on_disk = sorted(p.relative_to(package / demo_session.DEMO_ANALYSIS).as_posix()
                         for p in (package / demo_session.DEMO_ANALYSIS).rglob('*') if p.is_file())
        self.assertEqual(on_disk, sorted(manifest['files']))
        # Track outline for the demo row on the empty screen (GET /api/v1/demo).
        self.assertGreaterEqual(len(manifest.get('outline') or []), 2, 'Rebuild the demo: no track outline')
        for path in [package / demo_session.DEMO_MANIFEST, *(package / demo_session.DEMO_ANALYSIS).rglob('*.json')]:
            text = path.read_text()
            for secret in ('evhandel', 'Logger ID', '/Users/', '/private/'):
                self.assertNotIn(secret, text, path.name)
        self.assertIn("(str(root / 'demo'), 'demo')", (root / 'packaging/macos/backend.spec').read_text())

    def test_auth_origin_and_paths(self):
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        self.assertEqual(self.request('/api/v1/health')[0], 401)
        self.assertEqual(self.request('/api/v1/health', headers=cookie)[0], 200)
        self.assertEqual(self.request('/api/v1/health', headers={**cookie, 'Host': 'evil.example'})[0], 403)
        self.assertEqual(self.request('/api/v1/health', headers={**cookie, 'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(self.request('/assets/../../telemetry.py', headers=cookie)[0], 404)
        self.assertEqual(self.request('/assets/%2e%2e/telemetry.py', headers=cookie)[0], 404)
        self.assertEqual(self.request('/api/v1/imports', 'POST', cookie, json.dumps({'paths': ['/etc/passwd']}))[0], 403)

    def test_html_csp_header_allows_only_own_origin_and_arcgis(self):
        import re
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        for path in ('/', '/viewer'):
            with self.subTest(path=path):
                connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
                try:
                    connection.request('GET', path, headers=cookie)
                    response = connection.getresponse()
                    page = response.read().decode('utf-8')
                    self.assertEqual(response.status, 200)
                    header = response.getheader('Content-Security-Policy')
                finally:
                    connection.close()
                policy = {item.split()[0]: item.split()[1:] for item in header.split('; ')}
                sources = [source for values in policy.values() for source in values]
                self.assertNotIn('https:', sources)
                self.assertNotIn('blob:', sources)
                self.assertFalse([s for s in sources if 'fonts.g' in s or 'google' in s])
                self.assertEqual({s for s in sources if s.startswith('https://')}, {'https://ibasemaps-api.arcgis.com'})
                self.assertEqual(policy['img-src'], ["'self'", 'data:', 'https://ibasemaps-api.arcgis.com'])
                self.assertEqual(policy['connect-src'], ["'self'", 'https://ibasemaps-api.arcgis.com'])
                self.assertEqual(policy['font-src'], ["'self'"])
                self.assertEqual(policy['frame-ancestors'], ["'none'"])
                # The policies overlap: everything the page allows in <meta> must also be allowed by the header.
                meta = re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', page)[1].replace('&#x27;', "'")
                for directive in meta.split('; '):
                    name, *allowed = directive.split()
                    if name in ('base-uri', 'form-action'):
                        continue
                    header_sources = policy.get(name, policy['default-src'])
                    for source in allowed:
                        if source != "'none'":
                            self.assertIn(source, header_sources, f'{path}: {name} {source}')

    def test_bundled_assets_do_not_need_system_mime_files(self):
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        with patch('mimetypes._db', None), patch('mimetypes.init', side_effect=PermissionError('sandbox denied system MIME database')):
            for path, expected in [('/', 'text/html'), ('/assets/app.js', 'text/javascript'),
                                   ('/assets/app.css', 'text/css'), ('/assets/phasta-logo.png', 'image/png')]:
                with self.subTest(path=path):
                    connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
                    try:
                        connection.request('GET', path, headers=cookie)
                        response = connection.getresponse()
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.getheader('Content-Type').split(';')[0], expected)
                        self.assertTrue(response.read())
                    finally:
                        connection.close()

    def test_download_job_exposes_live_bytes_and_current_recording(self):
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        mid_transfer, release = threading.Event(), threading.Event()

        def worker(request, cancel, on_progress=None, stage=None):
            if request['kind'] == 'analyze':
                output = self.paths.staging / 'decoder' / 'analysis'
                output.mkdir(parents=True)
                return {'output': str(output), 'summary': {}}, output.parent
            directory = stage / 'device' / 'run' / 'downloads'
            directory.mkdir(parents=True)
            base = {'directory': str(directory), 'total': 1, 'downloaded': 0, 'current': 'a_7.xrz',
                    'current_size': 4000, 'bytes_total': 4000}
            on_progress({**base, 'current_bytes': 1000, 'bytes_done': 1000})
            mid_transfer.set()
            self.assertTrue(release.wait(3))
            (directory / 'a_7.xrz').write_bytes(b'recording')
            on_progress({**base, 'downloaded': 1, 'current_bytes': 4000, 'bytes_done': 4000})
            return {'paths': [str(directory / 'a_7.xrz')]}, stage

        with patch.object(self.api.service, 'worker', side_effect=worker):
            status, body = self.request('/api/v1/downloads', 'POST', {**cookie, 'Content-Type': 'application/json'},
                                        json.dumps({'host': '192.168.0.1', 'names': ['a_7.xrz']}))
            self.assertEqual(status, 202)
            job_id = json.loads(body)['job']['id']
            self.assertTrue(mid_transfer.wait(3))
            status, body = self.request('/api/v1/jobs/' + job_id, headers=cookie)
            job = json.loads(body)
            release.set()
            self.assertEqual((job['status'], job['downloaded'], job['total']), ('running', 0, 1))
            self.assertEqual((job['current'], job['current_bytes'], job['current_size']), ('a_7.xrz', 1000, 4000))
            self.assertAlmostEqual(job['progress'], .125)  # Half of the scale is transfer, 1000 of 4000 bytes.
            for _ in range(100):
                job = next(j for j in json.loads(self.request('/api/v1/jobs', headers=cookie)[1])['jobs'] if j['id'] == job_id)
                if job['status'] not in ('queued', 'running'):
                    break
                time.sleep(.05)
        self.assertEqual(job['status'], 'completed', job.get('error'))
        self.assertEqual((job['downloaded'], job['current_bytes'], job['bytes_done']), (1, 4000, 4000))

    def test_settings_survive_ports_and_server_never_reads_paths(self):
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        status, _ = self.request('/api/v1/settings', 'PUT', cookie, json.dumps({'offsets': {'a': {'east': 4, 'north': 3}}}))
        self.assertEqual(status, 200)
        status, body = self.request('/api/v1/settings', headers=cookie)
        self.assertEqual(json.loads(body)['offsets']['a']['north'], 3)
        self.assertEqual(self.api.server.server_address[0], '127.0.0.1')


if __name__ == '__main__':
    unittest.main()
