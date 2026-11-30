"""Version/build number: scripts/build-version.py rules, reading from the bundle and /api/v1/health."""
import http.client
import json
from pathlib import Path
import plistlib
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch

from app_backend.api import API
from app_core import app_version as app_version_module
from app_core.analysis_service import AnalysisService
from app_core.jobs import Jobs
from app_core.library import Library
from app_core.paths import Paths

ROOT = Path(__file__).resolve().parents[1]
BUILD_VERSION = runpy.run_path(str(ROOT / 'scripts/build-version.py'))


class BuildNumberRules(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.file = Path(self.tmp.name) / 'version.json'
        self.file.write_text(json.dumps({'version': '0.3.3', 'last_store_build': 9}))

    def tearDown(self):
        self.tmp.cleanup()

    def test_repository_file_is_valid(self):
        version, last = BUILD_VERSION['load'](ROOT / 'packaging/macos/version.json')
        self.assertRegex(version, r'^\d+(\.\d+){0,2}$')
        self.assertGreaterEqual(last, 9)  # 0.3.3 (9) is already uploaded to App Store Connect

    def test_default_is_next_build_and_local_build_does_not_record(self):
        resolve = BUILD_VERSION['resolve']
        self.assertEqual(resolve(self.file), ('0.3.3', 10))
        self.assertEqual(resolve(self.file, store=True), ('0.3.3', 10))
        self.assertEqual(resolve(self.file, version='1.0.0'), ('1.0.0', 10))
        # A local build may repeat an old number, but the file is not changed.
        self.assertEqual(resolve(self.file, build='9'), ('0.3.3', 9))
        self.assertEqual(json.loads(self.file.read_text())['last_store_build'], 9)

    def test_store_build_must_grow(self):
        resolve = BUILD_VERSION['resolve']
        for build in ('9', '1'):
            with self.assertRaisesRegex(ValueError, 'не больше'):
                resolve(self.file, build=build, store=True)
        with self.assertRaisesRegex(ValueError, 'ниже'):
            resolve(self.file, version='0.3.2', store=True)
        self.assertEqual(resolve(self.file, build='25', store=True), ('0.3.3', 25))

    def test_invalid_values_are_rejected(self):
        resolve = BUILD_VERSION['resolve']
        for version in ('1.0.0.0', 'v1', '1.0-beta', '', '01.0'):
            with self.assertRaises(ValueError):
                resolve(self.file, version=version)
        for build in ('0', '-1', '10.1', 'abc', '010'):
            with self.assertRaises(ValueError):
                resolve(self.file, build=build)
        self.file.write_text(json.dumps({'version': '0.3.3'}))
        with self.assertRaises(ValueError):
            resolve(self.file)

    def test_record_writes_once_and_refuses_reuse(self):
        record = BUILD_VERSION['record']
        self.assertEqual(record(self.file, '1.0.0', '10'), ('1.0.0', 10))
        self.assertEqual(json.loads(self.file.read_text()), {'version': '1.0.0', 'last_store_build': 10})
        with self.assertRaises(ValueError):
            record(self.file, '1.0.0', '10')
        self.assertEqual(BUILD_VERSION['resolve'](self.file), ('1.0.0', 11))

    def test_cli_prints_shell_friendly_pair(self):
        main = BUILD_VERSION['main']
        with patch('builtins.print') as printed:
            self.assertEqual(main(['resolve', '--file', str(self.file)]), 0)
        printed.assert_called_with('0.3.3', 10)
        with patch('builtins.print'):
            self.assertEqual(main(['resolve', '--file', str(self.file), '--store', '--build-number', '9']), 1)
            self.assertEqual(main(['record', '--file', str(self.file), '--version', '0.3.3']), 1)
        self.assertEqual(json.loads(self.file.read_text())['last_store_build'], 9)

    def test_profile_kind_from_decoded_plist(self):
        kind = BUILD_VERSION['profile_kind']
        self.assertEqual(kind({'Name': 'Phasta Development', 'ProvisionedDevices': ['UDID']}), 'development')
        self.assertEqual(kind({'Name': 'Phasta App Store'}), 'store')
        self.assertEqual(kind({'Name': 'Phasta Developer ID', 'ProvisionsAllDevices': True}), 'developer-id')
        with self.assertRaises(ValueError):
            kind([])

    def test_store_profile_enables_store_checks_and_needs_installer(self):
        resolve = BUILD_VERSION['resolve']
        # A store profile without --installer-identity (store=False) is rejected, even with a good number.
        with self.assertRaisesRegex(ValueError, 'installer-identity'):
            resolve(self.file, kind='store')
        # With a package, the number is checked strictly.
        with self.assertRaisesRegex(ValueError, 'не больше'):
            resolve(self.file, build='9', store=True, kind='store')
        self.assertEqual(resolve(self.file, store=True, kind='store'), ('0.3.3', 10))
        # --installer-identity with a dev or Developer ID profile is rejected.
        for other in ('development', 'developer-id'):
            with self.assertRaisesRegex(ValueError, 'требует профиль Mac App Store'):
                resolve(self.file, store=True, kind=other)
        # A dev profile without a package is an ordinary build; the number may repeat.
        self.assertEqual(resolve(self.file, build='9', kind='development'), ('0.3.3', 9))
        self.assertEqual(json.loads(self.file.read_text())['last_store_build'], 9)

    def test_cli_profile_kind_reads_profile_with_security_cms(self):
        main = BUILD_VERSION['main']
        profile = Path(self.tmp.name) / 'store.provisionprofile'
        profile.write_bytes(b'cms')
        decoded = plistlib.dumps({'Name': 'Phasta App Store', 'Entitlements': {}})
        with patch('subprocess.run', return_value=type('Done', (), {'returncode': 0, 'stdout': decoded})()) as run, \
                patch('builtins.print') as printed:
            self.assertEqual(main(['profile-kind', '--profile', str(profile)]), 0)
        self.assertEqual(run.call_args.args[0], ['security', 'cms', '-D', '-i', str(profile)])
        printed.assert_called_with('store')
        with patch('builtins.print'):
            self.assertEqual(main(['profile-kind', '--profile', str(profile.with_name('missing'))]), 1)
            self.assertEqual(main(['resolve', '--file', str(self.file), '--profile-kind', 'store']), 1)
            self.assertEqual(main(['resolve', '--file', str(self.file), '--store', '--profile-kind', 'development']), 1)
        with patch('builtins.print') as printed:
            self.assertEqual(main(['resolve', '--file', str(self.file), '--store', '--profile-kind', 'store']), 0)
        printed.assert_called_with('0.3.3', 10)


class RuntimeVersion(unittest.TestCase):
    def setUp(self):
        app_version_module._cached.cache_clear()
        self.addCleanup(app_version_module._cached.cache_clear)

    def test_checkout_uses_repository_version_without_build(self):
        expected = json.loads((ROOT / 'packaging/macos/version.json').read_text())['version']
        self.assertEqual(app_version_module.app_version(), {'version': expected, 'build': None, 'source': 'checkout'})

    def test_frozen_backend_reads_its_own_bundle(self):
        with tempfile.TemporaryDirectory() as tmp:
            contents = Path(tmp) / 'Phasta.app/Contents'
            (contents / 'MacOS').mkdir(parents=True)
            executable = contents / 'MacOS/phasta-backend'
            executable.write_bytes(b'')
            with (contents / 'Info.plist').open('wb') as stream:
                plistlib.dump({'CFBundleShortVersionString': '1.0.0', 'CFBundleVersion': '12'}, stream)
            with patch('sys.frozen', True, create=True), patch('sys.executable', str(executable)):
                self.assertEqual(app_version_module.app_version(), {'version': '1.0.0', 'build': '12', 'source': 'bundle'})
            app_version_module._cached.cache_clear()
            (contents / 'Info.plist').unlink()
            with patch('sys.frozen', True, create=True), patch('sys.executable', str(executable)):
                self.assertEqual(app_version_module.app_version(), {'version': None, 'build': None, 'source': 'unknown'})


class HealthReportsVersion(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.library = Library(Paths(Path(self.tmp.name) / 'library'))
        self.jobs = Jobs(self.library)
        self.api = API(self.library, self.jobs, AnalysisService(self.library), 'x' * 64)
        self.thread = threading.Thread(target=self.api.server.serve_forever)
        self.thread.start()

    def tearDown(self):
        self.api.server.shutdown()
        self.api.server.server_close()
        self.thread.join()
        self.jobs.close()
        self.library.close()
        self.tmp.cleanup()

    def test_health_contains_version_and_build(self):
        port = self.api.server.server_address[1]
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
        conn.request('GET', '/api/v1/health', headers={'Cookie': 'lapscope_session=' + 'x' * 64})
        reply = conn.getresponse()
        body = json.loads(reply.read())
        conn.close()
        self.assertEqual(reply.status, 200)
        expected = app_version_module.app_version()
        self.assertEqual((body['version'], body['build']), (expected['version'], expected['build']))
        self.assertTrue(body['ok'])


if __name__ == '__main__':
    unittest.main()
