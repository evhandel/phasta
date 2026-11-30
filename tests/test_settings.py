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
        # Маркеры торможения/разгона включены по умолчанию, сглаживание — 4 точки (с 26.11.2026).
        self.assertEqual((defaults['language'], defaults['smoothing'], defaults['driving_zones']), ('en', 4, True))
        old = {'google_maps_api_key': 'test-only-key', 'offsets': {'lap': {'east': 2, 'north': -1}}}
        with self.library.db:
            self.library.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps(old),))
        actual = self.library.settings()
        self.assertEqual(actual['offsets'], old['offsets'])
        self.assertEqual(actual['google_maps_api_key'], old['google_maps_api_key'])
        self.assertEqual(actual['language'], 'en')
        self.assertEqual(actual['smoothing'], 4)
        self.assertTrue(actual['driving_zones'], 'библиотека без сохранённого ключа получает новое значение по умолчанию')
        self.assertEqual(actual['trajectory_width'], 2)
        self.assertEqual(actual['chart_line_width'], 1)
        with self.library.db:
            self.library.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps({'language': 'ru', 'driving_zones': False}),))
        self.assertEqual(self.library.settings()['language'], 'ru')
        self.assertFalse(self.library.settings()['driving_zones'], 'сохранённый выбор пользователя не переписывается')
        self.assertEqual(actual['trajectory_colors'], ['#71d083', '#6fa8ff', '#f0d267', '#f06a5f'])
        # Прежние значения по умолчанию сохранялись вместе с любой настройкой: в своём слоте они
        # заменяются новыми, выбранные пользователем цвета остаются.
        with self.library.db:
            self.library.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps(
                {'trajectory_colors': ['#71d083', '#f07474', '#6ca8ff', '#123456']}),))
        self.assertEqual(self.library.settings()['trajectory_colors'], ['#71d083', '#6fa8ff', '#f0d267', '#123456'])
        with self.library.db:
            self.library.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps(
                {'trajectory_colors': ['#71d083', '#6fa8ff', '#f0d267', '#f08fc0']}),))
        self.assertEqual(self.library.settings()['trajectory_colors'], ['#71d083', '#6fa8ff', '#f0d267', '#f06a5f'],
                         'розовый D по умолчанию (26–28.11.2026) заменяется красноватым')
        self.assertEqual(self.library.db.execute('PRAGMA user_version').fetchone()[0], SCHEMA_VERSION)

    def test_stored_legacy_smoothing_default_becomes_new_default_once(self):
        def store(data):
            with self.library.db:
                self.library.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps(data),))
        # Прежние версии записывали «Выкл.» (1) вместе с любой настройкой: без метки это прежнее
        # значение по умолчанию, оно читается как 4. Другой сохранённый уровень остаётся.
        store({'language': 'ru', 'smoothing': 1, 'driving_zones': False})
        self.assertEqual(self.library.settings()['smoothing'], 4)
        store({'language': 'ru', 'smoothing': 3})
        self.assertEqual(self.library.settings()['smoothing'], 3)
        store({'language': 'ru', 'smoothing': 'bad'})
        self.assertEqual(self.library.settings()['smoothing'], 4)
        # Любая запись переносит прежнее значение и ставит метку; после неё «Выкл.» — выбор пользователя.
        store({'language': 'ru', 'smoothing': 1})
        self.library.settings({'language': 'en'})
        stored = json.loads(self.library.db.execute('SELECT data FROM settings WHERE id=1').fetchone()[0])
        self.assertEqual((stored['smoothing'], stored['smoothing_default']), (4, 4))
        self.library.settings({'smoothing': 1})
        self.library.settings({'language': 'ru'})
        self.library.close()
        self.library = Library(self.paths)
        self.assertEqual(self.library.settings()['smoothing'], 1, 'выбранное после перехода «Выкл.» не заменяется')

    def test_stored_legacy_chart_line_width_default_becomes_new_default_once(self):
        def store(data):
            with self.library.db:
                self.library.db.execute('INSERT OR REPLACE INTO settings VALUES (1,?)', (json.dumps(data),))
        # Прежние версии записывали 2 px вместе с любой настройкой: без метки это прежнее значение
        # по умолчанию, оно читается как 1 px. Другая сохранённая толщина остаётся.
        store({'language': 'ru', 'chart_line_width': 2})
        self.assertEqual(self.library.settings()['chart_line_width'], 1)
        store({'language': 'ru', 'chart_line_width': 1.5})
        self.assertEqual(self.library.settings()['chart_line_width'], 1.5)
        store({'language': 'ru', 'chart_line_width': 'bad'})
        self.assertEqual(self.library.settings()['chart_line_width'], 1)
        store({'language': 'ru', 'chart_line_width': 2})
        self.library.settings({'language': 'en'})
        stored = json.loads(self.library.db.execute('SELECT data FROM settings WHERE id=1').fetchone()[0])
        self.assertEqual((stored['chart_line_width'], stored['chart_line_width_default']), (1, 1))
        self.library.settings({'chart_line_width': 2})
        self.library.settings({'language': 'ru'})
        self.library.close()
        self.library = Library(self.paths)
        self.assertEqual(self.library.settings()['chart_line_width'], 2, 'выбранные после перехода 2 px не заменяются')

    def test_partial_preferences_and_offset_updates_survive_restart(self):
        self.library.settings({'google_maps_api_key': 'test-only-key', 'offsets': {'a': {'east': 1, 'north': 2}}})
        self.library.settings({'language': 'en', 'smoothing': 3, 'driving_zones': True,
                               'trajectory_colors': ['#123456', '#abcdef', '#ABCDEF', '#654321'], 'trajectory_width': 1.5,
                               'chart_line_width': 3.5})
        self.library.settings({'offsets': {'a': {'east': 3, 'north': 4}}})
        self.library.close()
        self.library = Library(self.paths)
        actual = self.library.settings()
        self.assertEqual((actual['language'], actual['smoothing'], actual['driving_zones']), ('en', 3, True))
        self.assertEqual(actual['google_maps_api_key'], 'test-only-key')
        self.assertEqual(actual['offsets']['a']['east'], 3)
        self.assertEqual(actual['trajectory_width'], 1.5)
        self.assertEqual(actual['chart_line_width'], 3.5)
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
            {'driving_zones': None}, {'follow_cursor': 1}, {'device_permissions_notice': 'yes'}, {'chart_layout': [{'id': 'speed', 'visible': 1}]},
            {'chart_layout': [{'id': 'rpm', 'visible': False, 'height': 240}] * 2},
            {'chart_layout': [{'id': 'speed', 'visible': True, 'height': 901}]},
            {'map_split': {'visible': True, 'width': 70, 'height': 280}},
            {'map_split': {'visible': 1, 'width': 50, 'height': 280}}, ['language'],
            {'trajectory_colors': ['#000000']}, {'trajectory_colors': ['red'] * 4},
            {'trajectory_colors': ['#000000'] * 3 + [None]},
            {'trajectory_width': True}, {'trajectory_width': .2}, {'trajectory_width': 6.5},
            {'trajectory_width': 2.25}, {'trajectory_width': float('nan')},
            {'chart_line_width': True}, {'chart_line_width': .25}, {'chart_line_width': 5.5},
            {'chart_line_width': 1.2}, {'chart_line_width': '2'}, {'chart_line_width': float('inf')},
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
            self.assertEqual(request()[1]['language'], 'en')
            status, settings = request({'language': 'ru', 'smoothing': 2, 'driving_zones': True, 'follow_cursor': False})
            self.assertEqual(status, 200)
            self.assertEqual(settings['smoothing'], 2)
            self.assertIs(request()[1]['follow_cursor'], False)
            self.assertEqual(request({'language': 'en', 'smoothing': False})[0], 400)
            self.assertEqual(request()[1]['language'], 'ru')
        finally:
            api.server.shutdown()
            api.server.server_close()
            thread.join()
            jobs.close()

    def test_export_embeds_only_display_preferences_and_no_secrets(self):
        from comparison import render_payload
        map_split = {'visible': False, 'width': 45.5, 'height': 315}
        preferences = self.library.settings({'map_split': map_split, 'language': 'en', 'smoothing': 8, 'driving_zones': True, 'follow_cursor': False,
                                             'chart_layout': [{'id': 'rpm', 'visible': False, 'height': 240}], 'chart_line_width': 1.5,
                                             'google_maps_api_key': 'private-test-key-not-for-export',
                                             'offsets': {'private-test-layout': {'east': 5, 'north': 6}}})
        document = render_payload({'track': 'Untranslated user circuit', 'laps': []}, display_settings=preferences)
        self.assertNotIn('private-test-key-not-for-export', document)
        self.assertNotIn('private-test-layout', document)
        embedded = json.loads(re.search(r'<script id="comparison-data" type="application/json">(.*?)</script>', document, re.S)[1])
        self.assertEqual(embedded['display_settings'], {'language': 'en', 'smoothing': 8, 'driving_zones': True, 'follow_cursor': False,
                                                        'map_split': map_split, 'chart_layout': [{'id': 'rpm', 'visible': False, 'height': 240}],
                                                        'trajectory_colors': ['#71d083', '#6fa8ff', '#f0d267', '#f06a5f'], 'trajectory_width': 2,
                                                        'chart_line_width': 1.5})
        self.assertEqual(embedded['track'], 'Untranslated user circuit')
        # CLI-отчёт без настроек библиотеки показывает маркеры, явное «выкл.» сохраняется.
        for given, expected in ((None, True), ({}, True), ({'driving_zones': False}, False), ({'driving_zones': 'false'}, True)):
            document = render_payload({'track': 'T', 'laps': []}, display_settings=given)
            embedded = json.loads(re.search(r'<script id="comparison-data" type="application/json">(.*?)</script>', document, re.S)[1])
            self.assertIs(embedded['display_settings']['driving_zones'], expected, given)
        # Сглаживание без настроек — 4 точки; переданное явно (в том числе «Выкл.») сохраняется.
        for given, expected in ((None, 4), ({}, 4), ({'smoothing': 1}, 1), ({'smoothing': 6}, 6), ({'smoothing': '2'}, 4)):
            document = render_payload({'track': 'T', 'laps': []}, display_settings=given)
            embedded = json.loads(re.search(r'<script id="comparison-data" type="application/json">(.*?)</script>', document, re.S)[1])
            self.assertEqual(embedded['display_settings']['smoothing'], expected, given)
            self.assertNotIn('smoothing_default', embedded['display_settings'])


if __name__ == '__main__':
    unittest.main()
