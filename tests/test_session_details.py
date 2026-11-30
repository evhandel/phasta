"""Session details patches, recording chronology and original-file boundaries."""
import http.client
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from app_backend.api import API
from app_core.analysis_service import AnalysisService
from app_core.jobs import Cancellation, Jobs
from app_core.library import Library
from app_core.paths import Paths
from app_core.session_info import recording_sort_key


class RecordingSortTests(unittest.TestCase):
    def test_source_conventions_and_precision(self):
        self.assertEqual(recording_sort_key({'listing': {'date': '02/03/2026', 'hour': '9:05'},
                                            'metadata': {'Log Date': '02/03/2026'}}), '2026-03-02T09:05')
        self.assertEqual(recording_sort_key({'metadata': {'Log Date': '02/03/2026', 'Log Time': '10:22:03'}}),
                         '2026-02-03T10:22:03')
        self.assertEqual(recording_sort_key({'listing': {'date': '31/02/2026'},
                                            'metadata': {'Log Date': '09/18/2026'}}), '2026-09-18')
        self.assertEqual(recording_sort_key({'date': '2026-09-18'}), '2026-09-18')
        self.assertEqual(recording_sort_key({'created': 1900000000, 'date': 'bad', 'metadata': []}), '')


class SessionDetailsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)
        self.sources = []
        self.ids = []
        for number in range(3):
            source = Path(self.tmp.name) / (str(number) + ' гонка.xrz')
            source.write_bytes(('recording %d' % number).encode())
            self.sources.append(source)
            row, _ = self.library.ingest(source, Cancellation())
            self.ids.append(row['id'])

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def test_bulk_patch_preserves_omissions_and_validates_every_row_first(self):
        self.library.attributes(self.ids[0], {'driver_name': 'Original', 'event_name': 'Event', 'notes': 'Keep'})
        result = self.library.bulk_attributes(self.ids[:2], {'vehicle_name': 'Kart'})
        self.assertEqual(len(result), 2)
        self.assertEqual(self.library.attributes(self.ids[0])['driver_name'], 'Original')
        self.assertEqual(self.library.attributes(self.ids[0])['notes'], 'Keep')
        before = [self.library.attributes(id) for id in self.ids]
        sport = self.library.add_catalog_entry('karts', {'name': 'KZ', 'kart_type': 'sport'})
        self.library.attributes(self.ids[1], {'kart_type': 'sport', 'kart_id': sport['id']})
        before = [self.library.attributes(id) for id in self.ids]
        for ids, update, error in [(self.ids[:2], {'kart_type': 'rental', 'driver_name': 'Changed'}, ValueError),
                                    ([self.ids[0], '0' * 64], {'driver_name': 'Changed'}, KeyError),
                                    (self.ids, {'driver_name': 'x' * 161}, ValueError),
                                    (self.ids, {'vehicle_name': None}, ValueError)]:
            with self.assertRaises(error):
                self.library.bulk_attributes(ids, update)
            self.assertEqual([self.library.attributes(id) for id in self.ids], before)
        self.library.bulk_attributes(self.ids[:1], {'driver_name': ''})
        self.assertEqual(self.library.attributes(self.ids[0])['driver_name'], '')

    def test_import_metadata_precedes_analysis_and_does_not_overwrite_duplicates(self):
        source = Path(self.tmp.name) / 'new.xrz'
        source.write_bytes(b'new metadata recording')
        service = AnalysisService(self.library)
        details = {'driver_name': 'Pilot', 'vehicle_name': 'Car', 'event_name': 'Race'}
        def worker(request, cancel, on_progress=None):
            row = next(row for row in self.library.sessions() if row['source_name'] == source.name)
            self.assertEqual({key: row['attributes'][key] for key in details}, details)
            raise RuntimeError('decoder failure')
        with patch.object(service, 'worker', side_effect=worker):
            with self.assertRaisesRegex(RuntimeError, 'decoder failure'):
                service.import_paths([source], Cancellation(), lambda *args, **progress: None, attributes=details)
        row = next(row for row in self.library.sessions() if row['source_name'] == source.name)
        self.library.ingest(source, Cancellation(), attributes={'driver_name': 'Overwrite'})
        self.assertEqual(self.library.attributes(row['id'])['driver_name'], 'Pilot')
        output = self.paths.staging / 'result'; output.mkdir()
        (output / 'viewer-metadata.json').write_text(json.dumps({'laps': []}))
        self.library.publish(row['id'], output, {'metadata': {'Driver': 'Source driver', 'Vehicle': 'Source vehicle'}})
        self.assertEqual(self.library.metadata(row['id'])['driver_display'], 'Pilot')
        self.library.attributes(row['id'], {'driver_name': '', 'vehicle_name': ''})
        self.assertEqual(self.library.metadata(row['id'])['driver_display'], 'Source driver')
        self.assertEqual(self.library.metadata(row['id'])['vehicle_display'], 'Source vehicle')
        self.assertEqual(self.library.metadata(row['id'])['event_display'], 'Race')

    def test_recording_chronology_ignores_import_clock_and_unknown_last(self):
        summaries = [{'metadata': {'Log Date': '10/24/2026', 'Log Time': '13:00:00'}},
                     {'listing': {'date': '24/10/2026', 'hour': '14:00:00'}}, {}]
        with self.library.db:
            for id, summary in zip(self.ids, summaries):
                self.library.db.execute('UPDATE sessions SET summary=?,created=? WHERE id=?',
                                        (json.dumps(summary), 2000000000 if id == self.ids[0] else 100, id))
        self.assertEqual([row['id'] for row in self.library.sessions()], [self.ids[1], self.ids[0], self.ids[2]])

    def test_device_list_receives_same_source_sort_key_and_order(self):
        service = AnalysisService(self.library)
        stage = self.paths.staging / 'device'; stage.mkdir()
        rows = [{'name': 'unknown'}, {'name': 'old', 'date': '28/09/2026', 'hour': '13:01'},
                {'name': 'new', 'date': '02/10/2026', 'hour': '12:30'}]
        with patch.object(service, 'worker', return_value=({'sessions': rows}, stage)):
            result = service.device('list', {}, Cancellation(), lambda *args: None)
        self.assertEqual([row['name'] for row in result['sessions']], ['new', 'old', 'unknown'])
        self.assertEqual(result['sessions'][0]['recording_sort_key'], '2026-10-02T12:30')

    def test_original_api_auth_filename_and_managed_path(self):
        jobs = Jobs(self.library)
        api = API(self.library, jobs, AnalysisService(self.library), 'test-token')
        thread = threading.Thread(target=api.server.serve_forever); thread.start()
        def request(path, method='GET', data=None, authenticated=True):
            conn = http.client.HTTPConnection('127.0.0.1', api.server.server_address[1], timeout=3)
            conn.request(method, '/api/v1/' + path, body=json.dumps(data) if data is not None else None,
                         headers={'Cookie': 'lapscope_session=test-token'} if authenticated else {})
            reply = conn.getresponse(); result = (reply.status, dict(reply.getheaders()), reply.read()); conn.close()
            return result
        try:
            path = 'sessions/' + self.ids[0] + '/original'
            self.assertEqual(request(path, authenticated=False)[0], 401)
            status, headers, data = request(path)
            self.assertEqual((status, data), (200, self.sources[0].read_bytes()))
            self.assertIn("filename*=UTF-8''0%20", headers['Content-Disposition'])
            self.assertNotIn('originals', headers['Content-Disposition'])
            self.assertEqual(request('sessions/' + '0' * 64 + '/original')[0], 404)
            patch_body = {'session_ids': self.ids[:2], 'attributes': {'driver_name': 'Bulk'}}
            self.assertEqual(request('sessions/attributes', 'PUT', patch_body)[0], 200)
            patch_body['session_ids'].append('0' * 64)
            patch_body['attributes']['driver_name'] = 'Changed'
            self.assertEqual(request('sessions/attributes', 'PUT', patch_body)[0], 404)
            self.assertEqual(self.library.attributes(self.ids[0])['driver_name'], 'Bulk')
            original = self.paths.root / self.library.row(self.ids[0])['original']
            original.unlink(); original.symlink_to(self.sources[1])
            self.assertEqual(request(path)[0], 404)
            with self.library.db:
                self.library.db.execute('UPDATE sessions SET original=? WHERE id=?', (str(self.sources[2]), self.ids[2]))
            self.assertEqual(request('sessions/' + self.ids[2] + '/original')[0], 404)
        finally:
            api.server.shutdown(); api.server.server_close(); thread.join(); jobs.close()


if __name__ == '__main__':
    unittest.main()
