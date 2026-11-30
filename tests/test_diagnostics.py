""""Report a problem": report contents, scrubbing of secrets and personal data, limits."""
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from app_core import diagnostics
from app_core.diagnostics import (ERRORS, MAX_REPORT_BYTES, ErrorLog, Redactor, build_report, library_snapshot,
                                  standalone_report)
from app_core.jobs import Cancellation
from app_core.support import public_pages, support_contact

ROOT = Path(__file__).resolve().parent.parent
HOME = '/Users/tester/Library/Containers/io.github.evhandel.phasta/Data'
SECRETS = {
    'refresh': 'v1.MrefreshTokenValue-123456789',
    'access': 'access-token-value-42',
    'jwt': 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhdXRoMHwxMjMifQ.c2lnbmF0dXJl',
    'arcgis': 'AAPKarcgisDistributionKey0123456789abcdef',
    'session': '0f' * 32,
    'password': 'hunter2-wifi',
}
DIRTY = f'''Traceback (most recent call last):
  File "{HOME}/Library/Application Support/io.github.evhandel.phasta/library.sqlite", line 1
  File "/Users/tester/dev/phasta/app_core/library.py", line 3
Authorization: Bearer {SECRETS['jwt']}
{{"refresh_token": "{SECRETS['refresh']}", "access_token":"{SECRETS['access']}", "expires_in": 3600}}
{{'password': '{SECRETS['password']}'}}
GET https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/3/2/1?token={SECRETS['arcgis']}&f=json
https://tenant.eu.auth0.com/authorize?client_id=public&state=opaque-state-1&code=one-time-code-2
Cookie: lapscope_session={SECRETS['session']}
passphrase: {SECRETS['password']}
Contact tester@example.com from Testers-MacBook-Pro.local, logged in as tester (Test Person)
Temporary /private/var/folders/ab/cd1234/T/phasta-stage/worker.log, media /Volumes/Racing Disk/runs/a.json
'''


def redactor(**extra):
    return Redactor(home=HOME, user='tester', full_name='Test Person', host='Testers-MacBook-Pro.local',
                    secrets=[SECRETS['arcgis'], SECRETS['session']], **extra)


class RedactionTests(unittest.TestCase):
    def test_tokens_keys_passwords_and_personal_paths_are_removed(self):
        clean = redactor()(DIRTY)
        for value in [*SECRETS.values(), 'opaque-state-1', 'one-time-code-2', 'tester@example.com', '/Users/tester',
                      'Testers-MacBook-Pro', 'tester', 'Test Person', '/private/var/folders', 'Racing Disk']:
            self.assertNotIn(value, clean)
        # What is useful for diagnosis stays: relative paths, the service host, field names.
        for kept in ['~/Library/Application Support/io.github.evhandel.phasta/library.sqlite', '~/dev/phasta/app_core/library.py',
                     'ibasemaps-api.arcgis.com', 'client_id=public', '"expires_in": 3600', 'Bearer <redacted>', '$TMPDIR/phasta-stage']:
            self.assertIn(kept, clean)

    def test_real_environment_names_are_found_without_explicit_values(self):
        value = 'error in %s/Library/x.log for %s' % (Path.home(), os.environ.get('USER', ''))
        clean = Redactor()(value)
        self.assertNotIn(str(Path.home()), clean)
        if len(os.environ.get('USER', '')) >= 3:
            self.assertNotIn(os.environ['USER'], clean.replace('<user>', ''))

    def test_session_metadata_and_recording_names_are_hidden_unless_chosen(self):
        text = 'Анализ: Ivan_Rustavi_a_0012.xrz; driver Ivan Petrov; copied Other_a_3.XRK'
        hidden = redactor(personal=['Ivan Petrov', 'Ivan_Rustavi_a_0012.xrz'])(text)
        self.assertNotIn('Ivan', hidden)
        self.assertNotIn('Other_a_3', hidden)
        self.assertIn('<recording>.XRK', hidden)
        self.assertEqual(redactor(hide_recordings=False)(text), text)

    def test_recording_names_with_spaces_are_hidden_whole(self):
        clean = redactor()
        self.assertEqual(clean('~/Documents/My Race 2026.xrk'), '~/…/<recording>.xrk')
        self.assertEqual(clean('"Тренировка Сочи.xrz"'), '"<recording>.xrz"')
        self.assertEqual(clean('/Volumes/Race Disk/runs/Ivanov Sochi.hrz'), '/Volumes/<volume>/…/<recording>.hrz')
        self.assertEqual(clean("No such file: '%s/runs/Ivanov Sochi.hrz'" % HOME), "No such file: '~/…/<recording>.hrz'")
        self.assertEqual(clean('«Мой заезд.drk»'), '«<recording>.drk»')
        # An unquoted path in the middle of a string: the neighbouring path and the text after it are untouched.
        self.assertEqual(clean('копирование /tmp/a.json и /Users/tester/x/My Race 2026.XRK: нет доступа'),
                         'копирование /tmp/a.json и ~/…/<recording>.XRK: нет доступа')
        # By the user's choice recording names stay; the volume name is always hidden.
        for text in ('~/Documents/My Race 2026.xrk', '"Тренировка Сочи.xrz"'):
            self.assertEqual(redactor(hide_recordings=False)(text), text)
        self.assertEqual(redactor(hide_recordings=False)('/Volumes/Race Disk/runs/Ivanov Sochi.hrz'), '/Volumes/<volume>/runs/Ivanov Sochi.hrz')

    def test_personal_folder_names_under_home_are_collapsed(self):
        clean = redactor()
        self.assertEqual(clean('import ~/Racing/Petrov Ivan/notes.json failed'), 'import ~/…/<file>.json failed')
        self.assertEqual(clean("folder '/Users/tester/Racing/Petrov Ivan'"), "folder '~/…'")
        self.assertEqual(clean('saved ~/Desktop/Petrov comparison.html'), 'saved ~/Desktop/…/<file>.html')
        self.assertEqual(clean('~/Library/Mobile Documents/com~apple~CloudDocs/Petrov/a.json'),
                         '~/Library/Mobile Documents/…/<file>.json')
        self.assertEqual(clean('/Users/tester/dev/x/dist/release.ab/Phasta.app/Contents/MacOS/phasta-backend'),
                         '~/…/Phasta.app/Contents/MacOS/phasta-backend')
        # What is useful stays: the system ~/Library, standard folders, code paths.
        for kept in ('~/Library/Application Support/io.github.evhandel.phasta/library.sqlite', '~/Documents',
                     '~/dev/phasta/app_core/library.py', 'boom in ~ with x'):
            self.assertEqual(clean(kept), kept)

    def test_account_ids_are_removed(self):
        clean = redactor()('user auth0|65a1b2c3d4e5f6a7b8c9d0e1, google-oauth2|112233445566778899001.')
        self.assertEqual(clean, 'user <account-id>, <account-id>.')
        self.assertEqual(redactor()('a | b, x|y, 100|200'), 'a | b, x|y, 100|200')

    def test_personal_values_do_not_damage_service_text(self):
        clean = redactor(personal=['100', '2026', 'Race', 'Practice', 'Library', 'Python', 'Ivo', 'Sochi'])
        self.assertEqual(clean.personal, ['Sochi'])
        text = 'download · running · 100% · 2026-11-23 · line 100 · Library: 3 sessions · library.py · Race at Sochi'
        self.assertEqual(clean(text), text.replace('Sochi', '<session-data>'))
        self.assertEqual(clean('Sochi2 and Sochi'), 'Sochi2 and <session-data>')
        self.assertEqual(clean('Sochi', personal=False), 'Sochi')

    def test_identifiers_are_shortened_and_placeholders_survive_short_user_names(self):
        clean = Redactor(home='/Users/user', user='user', full_name='', host='mac', secrets=())(
            'session 3fa9c1d2e4b5a6978877665544332211aabbccddeeff00112233445566778899 by user on mac; /Users/user/x')
        self.assertIn('session 3fa9c1d2…', clean)
        self.assertIn('<user>', clean)
        self.assertNotIn('<<', clean)


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        from app_core.library import Library
        from app_core.paths import Paths
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)
        source = Path(self.tmp.name) / 'Ivan_Rustavi_a_0012.xrz'
        source.write_bytes(b'recording')
        row, _ = self.library.ingest(source, Cancellation(), attributes={
            'driver_name': 'Ivan Petrov', 'vehicle_name': 'Tony Kart 401', 'event_name': 'Club Cup', 'track_name': 'Rustavi'})
        self.session_id = row['id']
        self.library.state(self.session_id, 'failed', 'Не удалось разобрать Ivan_Rustavi_a_0012.xrz в ' + str(source))
        self.library.save_job({'id': 'a' * 32, 'kind': 'download', 'status': 'running', 'progress': .5, 'message': 'Скачивание заездов',
                               'current': 'Ivan_Rustavi_a_0012.xrz', 'bytes_done': 10, 'bytes_total': 20, 'created': 1.7e9,
                               'result': {'latitude_deg': [41.6]}})
        self.library.save_job({'id': 'b' * 32, 'kind': 'import', 'status': 'failed', 'progress': 0, 'message': 'Копирование: Ivan_Rustavi_a_0012.xrz',
                               'error': {'code': 'operation_failed', 'message': 'нет доступа к /Users/tester/runs/Ivan_Rustavi_a_0012.xrz'},
                               'created': 1.7e9, 'finished': 1.7e9 + 5})

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def report(self, **options):
        with self.library.lock:
            snapshot = library_snapshot(self.library.db)
        return build_report(version={'version': '0.3.3', 'build': '10', 'source': 'bundle'}, snapshot=snapshot,
                            logs=diagnostics.worker_logs(self.paths.logs), **options)

    def test_default_report_has_environment_and_operation_but_no_session_metadata(self):
        result = self.report(client={'errors': [{'time': 't', 'kind': 'error', 'message': 'TypeError: x is undefined'}], 'ui': {'screen': 'device', 'language': 'en'}},
                             shell={'errors': [{'time': 't', 'source': 'backend', 'message': 'Local service exited with code 1'}],
                                    'os': 'Version 26.6.2 (Build 25G100)', 'arch': 'arm64', 'version': '0.3.3', 'build': '10'})
        text = result['text']
        for expected in ['Phasta 0.3.3 (build 10', 'macOS: ', 'Version 26.6.2', 'Architecture: arm64', 'Active jobs: 1',
                         'download · running · 50%', 'Local service exited with code 1', 'TypeError: x is undefined',
                         'screen device', 'Failed jobs', 'Session analysis errors', 'Session details: not included']:
            self.assertIn(expected, text)
        for private in ['Ivan', 'Petrov', 'Tony Kart', 'Club Cup', 'Rustavi', 'latitude', '41.6', 'track_outline', self.tmp.name]:
            self.assertNotIn(private, text)
        self.assertEqual(result['sections'][-1], {'id': 'sessions', 'count': None})
        self.assertRegex(result['filename'], r'^Phasta-diagnostics-\d{8}-\d{6}\.txt$')

    def test_session_metadata_only_with_explicit_choice_and_never_gps(self):
        for value in (None, 1, 'true', [True]):
            self.assertNotIn('Ivan Petrov', self.report(include_sessions=value)['text'])
        text = self.report(include_sessions=True)['text']
        for expected in ['Sessions (included by user choice)', 'Ivan Petrov', 'Tony Kart 401', 'Club Cup', 'Rustavi', 'Ivan_Rustavi_a_0012.xrz',
                         'current Ivan_Rustavi_a_0012.xrz']:
            self.assertIn(expected, text)
        for gps in ['latitude', 'longitude', '41.6', 'track_outline', 'gps.parquet']:
            self.assertNotIn(gps, text)
        self.assertNotIn(self.tmp.name, text)

    def test_size_is_bounded_and_newest_errors_are_kept(self):
        errors = ErrorLog(limit=500)
        for index in range(500):
            errors.record('api', 'error %d ' % index + 'x' * 5000)
        self.assertEqual(len(ErrorLog().entries()), 0)
        self.assertEqual(len(errors.entries()), 500)
        big = 'line\n' * 200000
        client = {'errors': [{'time': 't', 'kind': 'error', 'message': 'js %d ' % index + 'y' * 50000, 'stack': 'z\n' * 5000} for index in range(400)]}
        shell = {'errors': [{'time': 't', 'source': 's', 'message': 'm' * 50000}] * 400, 'log_tail': big}
        (self.paths.logs / 'worker.log').write_text('w' * 1000000)
        result = self.report(include_sessions=True, client=client, shell=shell, python_errors=errors.entries())
        self.assertLessEqual(result['bytes'], MAX_REPORT_BYTES)
        self.assertEqual(result['bytes'], len(result['text'].encode('utf-8')))
        self.assertIn('error 499', result['text'])
        self.assertIn('js 399', result['text'])
        self.assertIn('truncated', result['text'])

    def test_support_contact_survives_redaction(self):
        result = self.report(support={'email': 'help@example.com', 'url': 'https://example.com/support'})
        self.assertIn('Support contact: help@example.com / https://example.com/support', result['text'])
        self.assertEqual(result['text'].count('help@example.com'), 1)
        self.assertIn('Support contact: not configured', self.report(support={'email': '', 'url': ''})['text'])

    def test_session_names_do_not_replace_header_and_section_titles(self):
        with self.library.lock:
            self.library.db.execute("UPDATE session_attributes SET data=json_set(data, '$.event_name', 'Python', '$.kart_number', '100')")
            snapshot = library_snapshot(self.library.db)
        for session in snapshot['sessions']:
            session['personal'] += ['Library', 'Phasta']
        text = build_report(version={'version': '0.3.3', 'build': '100', 'source': 'bundle'}, snapshot=snapshot)['text']
        for kept in ('Phasta diagnostic report', 'Python: ', '== Python ==', 'Library schema', '(build 100,', 'running · 50%'):
            self.assertIn(kept, text)
        self.assertNotIn('Ivan', text)

    def test_ring_buffer_keeps_last_entries_with_trimmed_traceback(self):
        log = ErrorLog(limit=3)
        for index in range(5):
            try:
                raise RuntimeError('failure %d' % index)
            except RuntimeError as exc:
                log.record('job import', exc, exc)
        entries = log.entries()
        self.assertEqual([entry['message'] for entry in entries], ['failure 2', 'failure 3', 'failure 4'])
        self.assertIn('RuntimeError: failure 4', entries[-1]['traceback'])

    def test_standalone_report_reads_library_without_writing(self):
        self.library.close()
        database = self.paths.root / 'library.sqlite'
        before = database.read_bytes()
        result = standalone_report(self.paths.root, {'errors': [{'time': 't', 'source': 'backend', 'message': 'exit 1'}]})
        self.library = __import__('app_core.library', fromlist=['Library']).Library(self.paths)
        self.assertEqual(database.read_bytes(), before)
        self.assertIn('Failed jobs', result['text'])
        self.assertIn('exit 1', result['text'])
        self.assertNotIn('Ivan', result['text'])
        self.assertIsNone(standalone_report(Path(self.tmp.name) / 'missing', {})['sections'][-1]['count'])

    def test_standalone_report_hides_arcgis_key_like_main_path(self):
        self.library.close()
        key = 'customDistributionKeyValue-0123'
        config = Path(self.tmp.name) / 'arcgis.json'
        config.write_text(json.dumps({'arcgis_api_key': key}))
        with patch.dict(os.environ, {'LAPSCOPE_ARCGIS_CONFIG': str(config)}):
            result = standalone_report(self.paths.root, {'log_tail': 'tile request failed for key %s\n' % key})
        self.library = __import__('app_core.library', fromlist=['Library']).Library(self.paths)
        self.assertNotIn(key, result['text'])
        self.assertIn('tile request failed for key <redacted>', result['text'])

    def test_collection_never_reads_uptime_or_free_disk_space(self):
        with patch('shutil.disk_usage', side_effect=AssertionError('disk space')), \
                patch('os.statvfs', side_effect=AssertionError('disk space')), \
                patch('time.monotonic', side_effect=AssertionError('uptime')):
            self.report(include_sessions=True)
        for path in ('app_core/diagnostics.py', 'macos/Phasta/Diagnostics.swift', 'web/diagnostics.js'):
            source = (ROOT / path).read_text(encoding='utf-8')
            for forbidden in ('systemUptime', 'disk_usage', 'statvfs', 'volumeAvailableCapacity', 'kern.boottime', 'boot_time', 'performance.now'):
                self.assertNotIn(forbidden, source, path)


class APITests(unittest.TestCase):
    def setUp(self):
        try:
            from test_app_backend import APITests as Base
        except ImportError:
            from tests.test_app_backend import APITests as Base
        Base.setUp(self)
        self.base = Base
        ERRORS.clear()
        source = Path(self.tmp.name) / 'Ivan_Rustavi_a_0012.xrz'
        source.write_bytes(b'recording')
        row, _ = self.library.ingest(source, Cancellation(), attributes={'driver_name': 'Ivan Petrov'})
        self.session_id = row['id']
        self.cookie = {'Cookie': 'lapscope_session=' + 'x' * 64, 'Content-Type': 'application/json'}

    def tearDown(self):
        self.base.tearDown(self)
        ERRORS.clear()

    def request(self, path, method='GET', headers=None, body=None):
        return self.base.request(self, path, method, headers, body)

    def post(self, body):
        status, data = self.request('/api/v1/diagnostics', 'POST', self.cookie, json.dumps(body))
        return status, json.loads(data)

    def test_preview_then_download_returns_exactly_the_previewed_text(self):
        self.assertEqual(self.request('/api/v1/diagnostics', 'POST', {'Content-Type': 'application/json'}, '{}')[0], 401)
        status, report = self.post({'client': {'errors': [], 'ui': {'screen': 'settings'}}})
        self.assertEqual(status, 200)
        self.assertNotIn('Ivan', report['text'])
        status, saved = self.request('/api/v1/diagnostics/' + report['id'], headers=self.cookie)
        self.assertEqual((status, saved.decode('utf-8')), (200, report['text']))
        self.assertEqual(self.request('/api/v1/diagnostics/' + 'f' * 32, headers=self.cookie)[0], 404)
        self.assertEqual(self.post({'include_sessions': 'yes'})[0], 400)
        self.assertEqual(self.post({'paths': ['/etc/passwd']})[0], 400)
        self.assertIn('Ivan Petrov', self.post({'include_sessions': True})[1]['text'])
        for _ in range(5):
            self.post({})
        self.assertEqual(self.request('/api/v1/diagnostics/' + report['id'], headers=self.cookie)[0], 404)

    def test_backend_failures_are_recorded_and_cleaned(self):
        with patch.object(self.library, 'sessions', side_effect=RuntimeError('boom in %s with token=abcdef123456' % Path.home())):
            self.assertEqual(self.request('/api/v1/sessions', headers=self.cookie)[0], 500)
        text = self.post({})[1]['text']
        self.assertIn('GET /api/v1/sessions: RuntimeError: boom in ~', text)
        self.assertNotIn('abcdef123456', text)
        self.assertNotIn(str(Path.home()), text)
        self.assertNotIn('x' * 64, text)

    def test_failed_job_is_in_python_errors(self):
        def failing(cancel, update):
            raise ValueError('decoder crashed on Ivan_Rustavi_a_0012.xrz')
        job = self.jobs.submit('reanalyze', failing)
        for _ in range(100):
            if next(item for item in self.library.jobs() if item['id'] == job['id'])['status'] == 'failed':
                break
            __import__('time').sleep(.02)
        text = self.post({})[1]['text']
        self.assertIn('job reanalyze: ValueError: decoder crashed on <session-data>', text)
        self.assertNotIn('Ivan', text)

    def test_support_contact_is_one_validated_setting(self):
        self.assertEqual(json.loads(self.request('/api/v1/support', headers=self.cookie)[1]),
                         {**support_contact(), 'pages': public_pages()})
        self.assertEqual(support_contact('help@example.org', 'https://example.org/support'),
                         {'email': 'help@example.org', 'url': 'https://example.org/support'})
        self.assertEqual(support_contact('not an email', 'http://example.org'), {'email': '', 'url': ''})

    def test_public_pages_are_https_only(self):
        pages = public_pages()
        self.assertEqual(set(pages), {'support', 'privacy', 'map_terms'})
        self.assertTrue(all(url.startswith('https://') for url in pages.values()))
        self.assertEqual(public_pages('http://example.org/', 'https://u:p@example.org/', 'https://example.org/?k=1'),
                         {'support': '', 'privacy': '', 'map_terms': ''})


if __name__ == '__main__':
    unittest.main()
