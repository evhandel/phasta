"""Persistence and loopback boundary tests without hardware or the decoder."""
import http.client
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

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

    def test_device_worker_reports_only_complete_transfers(self):
        from app_core.device_service import execute
        stage = self.paths.staging
        progress = stage / 'download-progress.json'
        names = ['a_1.xrz', 'a_1.xrz', 'a_2.xrz']
        snapshots = []

        def transfer(command, stream, expected_size):
            snapshot = json.loads(progress.read_text())
            self.assertEqual(Path(snapshot.pop('directory')), Path(stream.name).parent)
            snapshots.append(snapshot)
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
        self.assertEqual(snapshots, [{'downloaded': 0, 'total': 2}, {'downloaded': 1, 'total': 2}])
        self.assertEqual(json.loads(progress.read_text())['downloaded'], 1)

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
                                    lambda progress, message, **details: counts.append(details))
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
                service.reanalyze(row['id'], True, Cancellation(), lambda *args: None)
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

    def test_auth_origin_and_paths(self):
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        self.assertEqual(self.request('/api/v1/health')[0], 401)
        self.assertEqual(self.request('/api/v1/health', headers=cookie)[0], 200)
        self.assertEqual(self.request('/api/v1/health', headers={**cookie, 'Host': 'evil.example'})[0], 403)
        self.assertEqual(self.request('/api/v1/health', headers={**cookie, 'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(self.request('/assets/../../telemetry.py', headers=cookie)[0], 404)
        self.assertEqual(self.request('/assets/%2e%2e/telemetry.py', headers=cookie)[0], 404)
        self.assertEqual(self.request('/api/v1/imports', 'POST', cookie, json.dumps({'paths': ['/etc/passwd']}))[0], 403)

    def test_settings_survive_ports_and_server_never_reads_paths(self):
        cookie = {'Cookie': 'lapscope_session=' + 'x' * 64}
        status, _ = self.request('/api/v1/settings', 'PUT', cookie, json.dumps({'offsets': {'a': {'east': 4, 'north': 3}}}))
        self.assertEqual(status, 200)
        status, body = self.request('/api/v1/settings', headers=cookie)
        self.assertEqual(json.loads(body)['offsets']['a']['north'], 3)
        self.assertEqual(self.api.server.server_address[0], '127.0.0.1')


if __name__ == '__main__':
    unittest.main()
