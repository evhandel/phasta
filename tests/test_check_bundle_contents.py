# SPDX-License-Identifier: GPL-3.0-or-later
"""scripts/check-bundle-contents.py on a synthetic bundle: a clean one passes, leaks are found.

Secret-like values are assembled from parts so that the repository itself does not contain
strings that look like real keys.
"""
import contextlib
import importlib.util
import io
import json
import marshal
import os
from pathlib import Path
import struct
import tempfile
import unittest
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('check_bundle_contents', ROOT / 'scripts/check-bundle-contents.py')
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)

FAKE_ARCGIS = 'AAPT' + 'k' * 20 + '.synthetic-' + '7' * 20
FAKE_AWS = 'AK' + 'IA' + 'Q' * 16
FAKE_JWT = 'ey' + 'J' + 'a' * 12 + '.ey' + 'J' + 'b' * 12 + '.' + 'c' * 12
FAKE_PEM = '-----BEGIN ' + 'PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----'


def pyz(modules):
    """PyInstaller PYZ: magic, python magic, TOC offset, zlib entries, marshal TOC."""
    body, toc, offset = b'', [], 12
    for name, text in modules.items():
        data = zlib.compress(marshal.dumps(compile(text, name, 'exec')))
        toc.append((name, (0, offset + len(body), len(data))))
        body += data
    return b'PYZ\0' + b'\0' * 4 + struct.pack('!i', 12 + len(body)) + body + marshal.dumps(toc)


def pkg(entries):
    """PyInstaller CArchive at the end of the executable: entries, TOC, cookie."""
    body, toc = b'', b''
    for name, kind, data in entries:
        stored = zlib.compress(data) if kind != 'z' else data
        raw_name = name.encode() + b'\0'
        raw_name += b'\0' * (-(len(raw_name) + 18) % 16)
        toc += struct.pack('!IIIIBc', 18 + len(raw_name), len(body), len(stored), len(data),
                           int(kind != 'z'), kind.encode()) + raw_name
        body += stored
    length = len(body) + len(toc) + struct.calcsize('!8sIIII64s')
    cookie = struct.pack('!8sIIII64s', b'MEI\014\013\012\013\016', length, len(body), len(toc), 314, b'Python')
    return b'\xcf\xfa\xed\xfe bootloader MEI\014\013\012\013\016 constant ' + body + toc + cookie


class BundleContentsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.app = Path(self.tmp.name) / 'Phasta.app'
        self.modules = {'app_core': '', 'app_core.support': "SUPPORT_EMAIL = %r" % checker.support_email(ROOT),
                        'numpy': '"""Автор: someone@example.org"""'}
        files = {
            'Contents/Info.plist': '<plist><string>io.github.evhandel.phasta</string></plist>',
            'Contents/MacOS/Phasta': 'native shell',
            'Contents/Resources/arcgis.json': json.dumps({'arcgis_api_key': FAKE_ARCGIS}),
            'Contents/Resources/community-public.json': json.dumps({'api_url': 'https://community.example.com',
                                                                     'client_id': 'public-native-client'}),
            'Contents/Resources/web/app.js': 'const support = %r; const tile = "https://ibasemaps-api.arcgis.com"; const icon = "logo@2x.png";'
                                             % checker.support_email(ROOT),
            'Contents/Resources/web/logo@2x.png': 'png',
            'Contents/Frameworks/libthird.dylib': 'built in /Users/runner/work/lib; maintainer dev@example.net',
        }
        for relative, text in files.items():
            path = self.app / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        os.symlink('../Resources/arcgis.json', self.app / 'Contents/Frameworks/arcgis.json')
        os.symlink('../Resources/web', self.app / 'Contents/Frameworks/web')
        with zipfile.ZipFile(self.app / 'Contents/Resources/base_library.zip', 'w') as archive:
            archive.writestr('encodings/utf_8.pyc', b'author mal@lemburg.com')
        self.write_backend()

    def tearDown(self):
        self.tmp.cleanup()

    def write_backend(self, extra=None):
        modules = dict(self.modules, **(extra or {}))
        data = pkg([('pyiboot01_bootstrap', 's', b'bootstrap'), ('PYZ.pyz', 'z', pyz(modules))])
        (self.app / 'Contents/MacOS/phasta-backend').write_bytes(data)

    def write(self, relative, data):
        path = self.app / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data if isinstance(data, bytes) else data.encode())

    def findings(self):
        return checker.Checker(self.app, ROOT, home=self.tmp.name).run()

    def rules(self):
        return {rule for rule, _ in self.findings()}

    def test_clean_bundle_passes_and_archives_are_read(self):
        found = checker.Checker(self.app, ROOT, home=self.tmp.name)
        self.assertEqual(found.run(), [])
        # Files + every PYZ module + PKG entries + zip members.
        self.assertGreaterEqual(found.entries, found.files + len(self.modules) + 1)

    def test_recordings_databases_and_dev_folders_are_rejected(self):
        for relative in ('Contents/Resources/runs/session.xrz', 'Contents/Resources/library/gps.parquet',
                         'Contents/Resources/library.sqlite', 'Contents/Resources/.env',
                         'Contents/Resources/maps.local.json', 'Contents/Resources/pyarrow/tests/data/x.orc',
                         'Contents/Resources/web/.DS_Store'):
            self.write(relative, 'x')
        found = self.findings()
        where = {path for _, path in found}
        self.assertIn('Contents/Resources/runs', where)
        self.assertIn('Contents/Resources/pyarrow/tests', where)
        for relative in ('Contents/Resources/library/gps.parquet', 'Contents/Resources/library.sqlite',
                         'Contents/Resources/.env', 'Contents/Resources/maps.local.json', 'Contents/Resources/web/.DS_Store'):
            self.assertIn(('запрещённый файл', relative), found)

    def test_only_files_listed_in_demo_manifest_are_allowed(self):
        import hashlib
        root = checker.DEMO_ROOT
        self.write(root + 'phasta-demo.xrz', 'demo')
        self.write(root + 'prepared/gps.parquet', 'gps')
        self.write(root + 'prepared/other.parquet', 'x')
        self.write(root + 'other.xrz', 'x')
        self.write(checker.DEMO_MANIFEST, json.dumps({'recording': 'phasta-demo.xrz', 'files': ['gps.parquet'],
                                                      'sha256': hashlib.sha256(b'demo').hexdigest()}))
        found = self.findings()
        for allowed in ('phasta-demo.xrz', 'prepared/gps.parquet'):
            self.assertNotIn(('запрещённый файл', root + allowed), found)
        for rejected in ('other.xrz', 'prepared/other.parquet'):
            self.assertIn(('запрещённый файл', root + rejected), found)
        # A substituted recording gets no exception.
        self.write(root + 'phasta-demo.xrz', 'user recording')
        found = self.findings()
        self.assertIn(('демо-запись не совпадает с demo.json', root + 'phasta-demo.xrz'), found)
        self.assertIn(('запрещённый файл', root + 'phasta-demo.xrz'), found)

    def test_cloud_and_test_modules_in_pyz_are_rejected(self):
        self.write_backend({'cloud': '', 'cloud.api': 'x = 1', 'app_core.tests': ''})
        modules = [path for rule, path in self.findings() if rule == 'запрещённый модуль']
        self.assertEqual(len(modules), 3)

    def test_secret_patterns_are_found_in_files_archives_and_pyz_without_printing_values(self):
        self.write('Contents/Frameworks/vendor.dylib', FAKE_PEM)
        with zipfile.ZipFile(self.app / 'Contents/Resources/base_library.zip', 'a') as archive:
            archive.writestr('token.txt', 'auth=' + FAKE_JWT)
        self.write_backend({'mychron': 'KEY = %r' % FAKE_AWS})
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = checker.main(['--app', str(self.app)])
        text = output.getvalue()
        self.assertEqual(code, 1)
        self.assertIn('[приватный ключ]: Contents/Frameworks/vendor.dylib', text)
        self.assertIn('[JWT]: Contents/Resources/base_library.zip!token.txt', text)
        self.assertIn('[ключ AWS]: Contents/MacOS/phasta-backend!PYZ.pyz!mychron', text)
        for value in (FAKE_PEM.splitlines()[0], FAKE_JWT, FAKE_AWS, FAKE_ARCGIS):
            self.assertNotIn(value, text)

    def test_arcgis_key_is_allowed_only_through_the_build_mechanism(self):
        self.assertEqual(self.findings(), [])
        # A key value in code or resources outside arcgis.json.
        self.write_backend({'app_core.imagery': 'FALLBACK = %r' % FAKE_ARCGIS})
        self.write('Contents/Resources/web/map-tiles.js', 'const key = "AAPK' + 'z' * 30 + '";')
        found = self.findings()
        self.assertIn(('значение ключа ArcGIS вне arcgis.json', 'Contents/MacOS/phasta-backend!PYZ.pyz!app_core.imagery'), found)
        self.assertIn(('ключ ArcGIS вне arcgis.json', 'Contents/Resources/web/map-tiles.js'), found)
        # An extra field or a file copy not made via the backend.spec mechanism.
        self.write_backend()
        self.write('Contents/Resources/web/map-tiles.js', '')
        self.write('Contents/Resources/arcgis.json', json.dumps({'arcgis_api_key': FAKE_ARCGIS, 'client_secret': 'x'}))
        self.write('Contents/Resources/web/arcgis.json', '{}')
        self.assertEqual(self.rules(), {'arcgis.json не по механизму backend.spec (только строка arcgis_api_key)',
                                        'arcgis.json вне Contents/Resources'})

    def test_empty_arcgis_key_is_a_valid_build_without_credential(self):
        self.write('Contents/Resources/arcgis.json', json.dumps({'arcgis_api_key': ''}))
        self.assertEqual(self.findings(), [])

    def test_private_community_fields_are_rejected(self):
        self.write('Contents/Resources/community-public.json', json.dumps({'client_id': 'x', 'client_secret': 'y'}))
        self.assertEqual(self.rules(), {'community-public.json не проходит allowlist публичных полей'})

    def test_personal_paths_and_emails_in_own_code(self):
        self.write('Contents/Frameworks/libother.dylib', 'built in /Users/somebody/src/lib')
        self.write('Contents/Resources/web/app.html', '<a href="mailto:tester@example.com">')
        found = self.findings()
        self.assertIn(('личный путь /Users/<имя>', 'Contents/Frameworks/libother.dylib'), found)
        self.assertIn(('e-mail (кроме контакта поддержки)', 'Contents/Resources/web/app.html'), found)
        # Password/token assignment is searched in resource text (JS/JSON/HTML): in marshal code
        # Python the name and value are stored separately, so the secret and e-mail patterns apply there.
        self.write('Contents/Resources/web/app.js', "const config = {password: 'hunter2-test-account'};")
        self.assertIn(('строковое значение пароля/токена/ключа', 'Contents/Resources/web/app.js'), self.findings())

    def test_builder_home_and_project_path_are_rejected(self):
        self.write('Contents/Resources/licenses/inventory.json', json.dumps({'source': str(ROOT / 'build/licenses')}))
        self.assertIn(('путь проекта или домашнего каталога сборщика', 'Contents/Resources/licenses/inventory.json'),
                      self.findings())

    def test_symlink_outside_bundle_and_unreadable_backend_archive(self):
        os.symlink(self.tmp.name, self.app / 'Contents/Resources/outside')
        self.write('Contents/MacOS/phasta-backend', b'bootloader MEI\014\013\012\013\016 broken')
        self.assertEqual(self.rules(), {'символическая ссылка за пределы бандла', 'нечитаемый архив PyInstaller'})

    def test_signed_store_bundle_keeps_its_provisioning_profile(self):
        self.write('Contents/embedded.provisionprofile', b'profile')
        self.write('Contents/_CodeSignature/CodeResources', b'<plist/>')
        self.assertEqual(self.findings(), [])


if __name__ == '__main__':
    unittest.main()
