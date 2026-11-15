"""Local view preferences survive restart and invalid updates are atomic."""
import http.client
import json
import re
from pathlib import Path
import tempfile
import threading
import unittest

from app_backend.api import API
from app_core.analysis_service import AnalysisService
from app_core.jobs import Jobs
from app_core.library import Library, SCHEMA_VERSION
from app_core.paths import Paths


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def test_new_and_legacy_settings_get_safe_defaults_without_schema_change(self):
        defaults = self.library.settings()
        self.assertEqual((defaults['language'], defaults['smoothing'], defaults['driving_zones']), ('ru', 1, False))
        old = {'google_maps_api_key': 'test-only-key', 'offsets': {'lap': {'east': 2, 'north': -1}}}
        with self.library.db:
            self.library.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps(old),))
        actual = self.library.settings()
        self.assertEqual(actual['offsets'], old['offsets'])
        self.assertEqual(actual['google_maps_api_key'], old['google_maps_api_key'])
        self.assertEqual(actual['language'], 'ru')
        self.assertEqual(actual['smoothing'], 1)
        self.assertFalse(actual['driving_zones'])
        self.assertEqual(actual['trajectory_width'], 2)
        self.assertEqual(actual['trajectory_colors'], ['#71d083', '#f07474', '#6ca8ff', '#f2d35e'])
        self.assertEqual(self.library.db.execute('PRAGMA user_version').fetchone()[0], SCHEMA_VERSION)

    def test_partial_preferences_and_offset_updates_survive_restart(self):
        self.library.settings({'google_maps_api_key': 'test-only-key', 'offsets': {'a': {'east': 1, 'north': 2}}})
        self.library.settings({'language': 'en', 'smoothing': 3, 'driving_zones': True,
                               'trajectory_colors': ['#123456', '#abcdef', '#ABCDEF', '#654321'], 'trajectory_width': 1.5})
        self.library.settings({'offsets': {'a': {'east': 3, 'north': 4}}})
        self.library.close()
        self.library = Library(self.paths)
        actual = self.library.settings()
        self.assertEqual((actual['language'], actual['smoothing'], actual['driving_zones']), ('en', 3, True))
        self.assertEqual(actual['google_maps_api_key'], 'test-only-key')
        self.assertEqual(actual['offsets']['a']['east'], 3)
        self.assertEqual(actual['trajectory_width'], 1.5)
        self.assertEqual(actual['trajectory_colors'], ['#123456', '#abcdef', '#ABCDEF', '#654321'])
        self.library.settings({'language': 'ru'})
        self.assertEqual(self.library.settings()['smoothing'], 3)

    def test_bad_preferences_never_partially_save(self):
        before = self.library.settings({'language': 'en', 'smoothing': 4, 'driving_zones': True})
        cases = [
            {'language': 'de'}, {'language': None}, {'language': ['en']},
            {'smoothing': True}, {'smoothing': 2.0}, {'smoothing': '2'},
            {'smoothing': 0}, {'smoothing': 9}, {'smoothing': None},
            {'language': 'ru', 'smoothing': 99},
            {'language': 'ru', 'driving_zones': 1}, {'driving_zones': 'false'},
            {'driving_zones': None}, {'follow_cursor': 1}, {'chart_layout': [{'id': 'speed', 'visible': 1}]},
            {'chart_layout': [{'id': 'rpm', 'visible': False, 'height': 240}] * 2},
            {'chart_layout': [{'id': 'speed', 'visible': True, 'height': 901}]},
            {'map_split': {'visible': True, 'width': 70, 'height': 280}},
            {'map_split': {'visible': 1, 'width': 50, 'height': 280}}, ['language'],
            {'trajectory_colors': ['#000000']}, {'trajectory_colors': ['red'] * 4},
            {'trajectory_colors': ['#000000'] * 3 + [None]},
            {'trajectory_width': True}, {'trajectory_width': .2}, {'trajectory_width': 6.5},
            {'trajectory_width': 2.25}, {'trajectory_width': float('nan')},
        ]
        for patch in cases:
            with self.subTest(patch=patch):
                with self.assertRaises(ValueError):
                    self.library.settings(patch)
                self.assertEqual(self.library.settings(), before)

    def test_http_preferences_validation_and_roundtrip(self):
        jobs = Jobs(self.library)
        api = API(self.library, jobs, AnalysisService(self.library), 'test-session-token')
        thread = threading.Thread(target=api.server.serve_forever)
        thread.start()
        def request(body=None):
            connection = http.client.HTTPConnection('127.0.0.1', api.server.server_address[1], timeout=3)
            connection.request('GET' if body is None else 'PUT', '/api/v1/settings',
                               body=None if body is None else json.dumps(body),
                               headers={'Cookie': 'lapscope_session=test-session-token', 'Content-Type': 'application/json'})
            response = connection.getresponse()
            result = response.status, json.loads(response.read())
            connection.close()
            return result
        try:
            self.assertEqual(request()[1]['language'], 'ru')
            status, settings = request({'language': 'en', 'smoothing': 2, 'driving_zones': True, 'follow_cursor': False})
            self.assertEqual(status, 200)
            self.assertEqual(settings['smoothing'], 2)
            self.assertIs(request()[1]['follow_cursor'], False)
            self.assertEqual(request({'language': 'ru', 'smoothing': False})[0], 400)
            self.assertEqual(request()[1]['language'], 'en')
        finally:
            api.server.shutdown()
            api.server.server_close()
            thread.join()
            jobs.close()

    def test_export_embeds_only_display_preferences_and_no_secrets(self):
        from comparison import render_payload
        map_split = {'visible': False, 'width': 45.5, 'height': 315}
        preferences = self.library.settings({'map_split': map_split, 'language': 'en', 'smoothing': 8, 'driving_zones': True, 'follow_cursor': False,
                                             'chart_layout': [{'id': 'rpm', 'visible': False, 'height': 240}],
                                             'google_maps_api_key': 'private-test-key-not-for-export',
                                             'offsets': {'private-test-layout': {'east': 5, 'north': 6}}})
        document = render_payload({'track': 'Untranslated user circuit', 'laps': []}, display_settings=preferences)
        self.assertNotIn('private-test-key-not-for-export', document)
        self.assertNotIn('private-test-layout', document)
        embedded = json.loads(re.search(r'<script id="comparison-data" type="application/json">(.*?)</script>', document, re.S)[1])
        self.assertEqual(embedded['display_settings'], {'language': 'en', 'smoothing': 8, 'driving_zones': True, 'follow_cursor': False,
                                                        'map_split': map_split, 'chart_layout': [{'id': 'rpm', 'visible': False, 'height': 240}],
                                                        'trajectory_colors': ['#71d083', '#f07474', '#6ca8ff', '#f2d35e'], 'trajectory_width': 2})
        self.assertEqual(embedded['track'], 'Untranslated user circuit')


if __name__ == '__main__':
    unittest.main()
