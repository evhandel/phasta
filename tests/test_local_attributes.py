"""Local annotations survive decoder changes and never alter source telemetry."""
import http.client
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

from app_backend.api import API
from app_core.analysis_service import AnalysisService
from app_core.jobs import Cancellation, Jobs
from app_core.library import Library, SCHEMA_VERSION
from app_core.paths import Paths


class LocalAttributesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)
        source = Path(self.tmp.name) / 'lap.xrz'
        source.write_bytes(b'unchanged original')
        self.row, _ = self.library.ingest(source, Cancellation())
        self.session_id = self.row['id']

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def publish(self, track='Original track'):
        folder = self.paths.staging / 'output'
        folder.mkdir()
        (folder / 'laps').mkdir()
        lap = {'id': self.session_id + ':2', 'session_id': self.session_id,
               'lap': 2, 'eligible': True, 'duration_ms': 60000}
        (folder / 'viewer-metadata.json').write_text(json.dumps({
            'session_id': self.session_id, 'track': track, 'laps': [lap]}))
        (folder / 'laps' / '2.json').write_text(json.dumps({**lap,
            'latitude_deg': [40, 40, 40.001, 40.001, 40],
            'longitude_deg': [44, 44.001, 44.001, 44, 44]}))
        self.library.publish(self.session_id, folder, {'track': track})

    def test_attributes_survive_reanalysis_and_restart(self):
        self.publish()
        kart = self.library.add_catalog_entry('karts', {'name': 'Sodi RT8', 'kart_type': 'rental'})
        values = {'kart_type': 'rental', 'kart_id': kart['id'], 'kart_number': '12',
                  'driver_name': 'Pilot', 'vehicle_name': 'Kart', 'event_name': 'Race',
                  'weather': 'Сухо, +20', 'notes': 'Новые тормоза', 'track_name': 'Local venue', 'configuration': 'Короткая'}
        self.library.attributes(self.session_id, values)
        before = self.library.sessions()[0]
        self.publish('Original track revised')
        self.library.close()
        self.library = Library(self.paths)
        after = self.library.sessions()[0]
        self.assertEqual(after['attributes'], before['attributes'])
        self.assertEqual(after['track'], 'Original track revised')
        self.assertEqual(after['track_display'], 'Local venue')
        self.assertEqual(after['imported_at'], before['created'])
        self.assertEqual(after['attributes']['tire_id'], 'rental-default')
        self.assertEqual((self.paths.root / self.row['original']).read_bytes(), b'unchanged original')
        self.assertEqual(self.library.metadata(self.session_id)['session_id'], self.session_id)

    def test_annotations_are_validated_and_invalid_patch_is_atomic(self):
        self.library.attributes(self.session_id, {'notes': 'Keep me'})
        invalid = [{'notes': 'Changed', 'unexpected': 'x'}, {'kart_type': 'car'}, {'notes': None},
                   {'notes': 'x' * 5001}, {'kart_id': 'missing'}, {'tire_id': 'missing'}]
        sport = self.library.add_catalog_entry('karts', {'name': 'KZ', 'kart_type': 'sport'})
        invalid.append({'kart_type': 'rental', 'kart_id': sport['id']})
        for update in invalid:
            with self.subTest(update=str(update)[:100]), self.assertRaises(ValueError):
                self.library.attributes(self.session_id, update)
        self.assertEqual(self.library.attributes(self.session_id)['notes'], 'Keep me')
        with self.assertRaises(KeyError):
            self.library.attributes('0' * 64, {'notes': 'No orphan'})

    def test_rental_default_and_unknown_sport_tires(self):
        self.library.attributes(self.session_id, {'kart_type': 'rental'})
        self.assertEqual(self.library.attributes(self.session_id)['tire_id'], 'rental-default')
        self.library.attributes(self.session_id, {'kart_type': 'sport'})
        self.assertEqual(self.library.attributes(self.session_id)['tire_id'], '')
        tire = self.library.add_catalog_entry('tires', {'name': 'Vega XH4'})
        self.library.attributes(self.session_id, {'tire_id': tire['id']})
        self.assertEqual(self.library.attributes(self.session_id)['tire_id'], tire['id'])

    def test_catalog_deduplicates_names_and_separates_kart_types(self):
        first = self.library.add_catalog_entry('karts', {'name': '  Sodi   RT8  ', 'kart_type': 'rental'})
        again = self.library.add_catalog_entry('karts', {'name': 'sodi rt8', 'kart_type': 'rental'})
        sport = self.library.add_catalog_entry('karts', {'name': 'Sodi RT8', 'kart_type': 'sport'})
        self.assertEqual(first['id'], again['id'])
        self.assertNotEqual(first['id'], sport['id'])
        self.assertEqual(first['name'], 'Sodi RT8')
        for kind, entry in [('tires', {'name': ' '}), ('karts', {'name': 'x'}),
                            ('tires', {'name': 'x', 'kart_type': 'sport'}), ('karts', {'name': 'x', 'kart_type': []})]:
            with self.subTest(kind=kind, entry=entry), self.assertRaises(ValueError):
                self.library.add_catalog_entry(kind, entry)

    def test_outline_is_bounded_real_geometry_and_cached(self):
        self.publish()
        outline = self.library.sessions()[0]['track_outline']
        self.assertGreaterEqual(len(outline), 4)
        self.assertLessEqual(len(outline), 128)
        self.assertTrue(all(0 <= value <= 1 for point in outline for value in point))
        self.assertGreater(outline[0][1], outline[2][1])  # North is up in SVG.
        with patch.object(Path, 'read_text', side_effect=AssertionError('Polling must reuse preview')):
            self.assertEqual(self.library.sessions()[0]['track_outline'], outline)

    def test_sessions_without_gps_do_not_invent_outline(self):
        self.assertEqual(self.library.sessions()[0]['track_outline'], [])
        self.publish()
        self.assertTrue(self.library.sessions()[0]['track_outline'])

    def test_schema_one_upgrade_preserves_existing_rows(self):
        self.library.close()
        connection = sqlite3.connect(self.paths.root / 'library.sqlite')
        connection.executescript('DROP TABLE session_attributes; DROP TABLE catalogs; PRAGMA user_version=1;')
        connection.close()
        self.library = Library(self.paths)
        self.assertEqual(self.library.db.execute('PRAGMA user_version').fetchone()[0], SCHEMA_VERSION)
        self.assertEqual(self.library.sessions()[0]['id'], self.session_id)
        self.assertEqual(self.library.sessions()[0]['attributes']['notes'], '')
        self.assertEqual(len(self.library.catalogs()['tires']), 1)

    def test_known_recording_date_precedes_unknown_date(self):
        source = Path(self.tmp.name) / 'other.xrz'
        source.write_bytes(b'older race added later')
        second, _ = self.library.ingest(source, Cancellation())
        with self.library.db:
            self.library.db.execute('UPDATE sessions SET summary=? WHERE id=?',
                                    (json.dumps({'date': '01/01/2000'}), second['id']))
        self.assertEqual(self.library.sessions()[0]['id'], second['id'])

    def test_http_catalogs_and_attributes_roundtrip(self):
        jobs = Jobs(self.library)
        api = API(self.library, jobs, AnalysisService(self.library), 'test-token')
        thread = threading.Thread(target=api.server.serve_forever)
        thread.start()
        def request(path, method='GET', body=None):
            conn = http.client.HTTPConnection('127.0.0.1', api.server.server_address[1], timeout=3)
            conn.request(method, '/api/v1/' + path, body=json.dumps(body) if body is not None else None,
                         headers={'Cookie': 'lapscope_session=test-token'})
            response = conn.getresponse()
            status, result = response.status, json.loads(response.read())
            conn.close()
            return status, result
        try:
            status, catalogs = request('catalogs')
            self.assertEqual(status, 200)
            self.assertEqual(catalogs['tires'][0]['id'], 'rental-default')
            status, added = request('catalogs/karts', 'POST', {'name': 'Rental', 'kart_type': 'rental'})
            self.assertEqual(status, 200)
            path = 'sessions/' + self.session_id
            status, saved = request(path + '/attributes', 'PUT', {'kart_type': 'rental', 'kart_id': added['entry']['id'], 'notes': 'Local'})
            self.assertEqual(status, 200)
            self.assertEqual(saved['session']['attributes']['notes'], 'Local')
            self.assertEqual(request(path)[1]['session']['attributes']['notes'], 'Local')
            self.assertEqual(request(path + '/attributes', 'PUT', {'notes': 7})[0], 400)
            self.assertEqual(request('sessions/' + '0' * 64 + '/attributes', 'PUT', {'notes': 'x'})[0], 404)
        finally:
            api.server.shutdown()
            api.server.server_close()
            thread.join()
            jobs.close()


if __name__ == '__main__':
    unittest.main()
