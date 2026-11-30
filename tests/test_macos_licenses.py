# SPDX-License-Identifier: GPL-3.0-or-later
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'scripts' / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


collector = load('license_collector', 'collect-macos-licenses.py')
verifier = load('license_verifier', 'verify-macos-licenses.py')


class Distribution:
    def __init__(self, root, name, notices=True):
        self.root = root
        self.version = '1.0'
        self.metadata = {'Name': name, 'License-Expression': 'MIT'}
        self.files = [Path(name) / '__init__.py']
        if notices:
            self.files += [Path(name) / 'LICENSE', Path(name) / 'embedded/LICENSE']
        for path in self.files:
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_text('test code' if path.suffix == '.py' else 'Copyright <supplier>\nTest license')

    def locate_file(self, path):
        return self.root / path


class LicenseCollectionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.python = self.root / 'python'
        self.stdlib = self.python / 'lib/python3.14'
        self.stdlib.mkdir(parents=True)
        (self.stdlib / 'LICENSE.txt').write_text('PSF notice')
        for name in ['LICENSE', 'THIRD_PARTY.md', 'vendor/mychron_wifi/LICENSE', 'web/fonts/OFL.txt']:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('test notice')
        self.out = self.root / 'build/licenses'
        self.dist = Distribution(self.root / '.venv-build/site-packages', 'included')
        self.unused = Distribution(self.root / '.venv-build/site-packages', 'build-only')
        for target, value in [(('ROOT',), self.root), (('sys', 'base_prefix'), str(self.python))]:
            obj = collector if len(target) == 1 else getattr(collector, target[0])
            patcher = patch.object(obj, target[-1], value)
            patcher.start(); self.addCleanup(patcher.stop)
        patcher = patch.object(collector.sysconfig, 'get_path', return_value=str(self.stdlib))
        patcher.start(); self.addCleanup(patcher.stop)

    def collect(self, dist=None):
        dist = dist or self.dist
        return collector.collect(self.out, [('included', str(dist.locate_file(dist.files[0])), 'PYMODULE')], [], [dist, self.unused])

    def test_graph_selection_cleanup_and_nested_notices(self):
        self.out.mkdir(parents=True)
        (self.out / 'stale.txt').write_text('old')
        manifest = self.collect()
        self.assertFalse((self.out / 'stale.txt').exists())
        names = {c['name'] for c in manifest['components']}
        self.assertIn('included', names)
        self.assertNotIn('build-only', names)
        included = next(c for c in manifest['components'] if c['name'] == 'included')
        self.assertEqual(len(included['notices']), 2)
        self.assertNotEqual(*[n['path'] for n in included['notices']])
        self.assertIn('&lt;supplier&gt;', (self.out / 'index-ru.html').read_text())
        self.assertNotIn(str(self.root), json.dumps(manifest))
        self.assertEqual(manifest, self.collect())

    def test_missing_python_notice_fails(self):
        (self.stdlib / 'LICENSE.txt').unlink()
        with self.assertRaisesRegex(RuntimeError, 'Python license is missing'):
            self.collect()

    def test_metadata_license_is_not_a_notice(self):
        dist = Distribution(self.dist.root, 'missing', notices=False)
        with self.assertRaisesRegex(RuntimeError, 'No license text'):
            self.collect(dist)

    def test_missing_listed_notice_fails(self):
        self.dist.locate_file(self.dist.files[-1]).unlink()
        with self.assertRaisesRegex(RuntimeError, 'Missing or empty notice'):
            self.collect()

    def test_unknown_binary_owner_fails(self):
        with self.assertRaisesRegex(RuntimeError, 'Unmapped packaged code'):
            collector.collect(self.out, [], [('unknown.dylib', '/unknown/unknown.dylib', 'BINARY')], [])

    def test_refuses_unrelated_output_directory(self):
        with self.assertRaisesRegex(RuntimeError, 'dedicated'):
            collector.collect(self.root, [], [], [])
        self.assertTrue((self.root / 'LICENSE').exists())

    def test_framework_python_layout(self):
        legacy = self.python / 'Resources/English.lproj/License.rtf'
        legacy.parent.mkdir(parents=True)
        legacy.write_text('legacy notice')
        self.assertEqual(collector.python_notice(self.python, self.stdlib), self.stdlib / 'LICENSE.txt')
        (self.stdlib / 'LICENSE.txt').unlink()
        self.assertEqual(collector.python_notice(self.python, self.stdlib), legacy)

    def test_extra_notice_is_collected_and_required(self):
        dist = Distribution(self.dist.root, 'matplotlib')
        extra = 'matplotlib/mpl-data/fonts/pdfcorefonts/readme.txt'
        path = dist.locate_file(extra)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('Adobe AFM permission')
        dist.files.append(Path(extra))
        manifest = self.collect(dist)
        notices = next(c for c in manifest['components'] if c['name'] == 'matplotlib')['notices']
        self.assertIn('matplotlib/' + extra, [n['path'] for n in notices])
        dist.files.remove(Path(extra))
        with self.assertRaisesRegex(RuntimeError, 'Review notice location'):
            self.collect(dist)

    def test_unused_matplotlib_data_is_excluded(self):
        prefix = 'matplotlib/mpl-data/'
        kept = [prefix + name for name in ['fonts/ttf/DejaVuSans.ttf', 'fonts/ttf/LICENSE_DEJAVU', 'fonts/afm/cmr10.afm',
                                           'fonts/pdfcorefonts/Helvetica.afm', 'fonts/pdfcorefonts/readme.txt', 'matplotlibrc']]
        dropped = [prefix + name for name in ['images/home.svg', 'sample_data/grace_hopper.jpg',
                                              'sample_data/axes_grid/bivariate_normal.npy', 'fonts/afm/phvr8a.afm']]
        toc = [(name, '/source/' + name, 'DATA') for name in kept + dropped]
        self.assertEqual([entry[0] for entry in collector.exclude_unused_data(toc)], kept)

    def test_fallback_hash_and_version_are_required(self):
        fallback = self.root / 'packaging/macos/licenses/missing-1.0'
        fallback.mkdir(parents=True)
        notice = fallback / 'LICENSE.txt'
        notice.write_text('pinned notice')
        record = {'name': 'missing', 'version': '1.0', 'files': [{'file': notice.name, 'sha256': collector.digest(notice)}]}
        (fallback / 'provenance.json').write_text(json.dumps(record))
        dist = Distribution(self.dist.root, 'missing', notices=False)
        self.collect(dist)
        notice.write_text('changed')
        with self.assertRaisesRegex(RuntimeError, 'hash mismatch'):
            self.collect(dist)


class PackageVerificationTests(unittest.TestCase):
    def test_notice_tampering_and_unknown_macho_are_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            app = Path(temp) / 'Phasta.app'
            folder = app / 'Contents/Resources/licenses'
            folder.mkdir(parents=True)
            notice = folder / 'LICENSE'
            notice.write_text('notice')
            manifest = {'components': [{'name': n, 'notices': [{'path': 'LICENSE', 'sha256': verifier.sha(notice)}]} for n in ['Phasta', 'pyinstaller']], 'binaries': [], 'limitations': []}
            (folder / 'manifest.json').write_text(json.dumps(manifest))
            for name in ['Phasta', 'phasta-backend']:
                path = app / 'Contents/MacOS' / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(bytes.fromhex('cffaedfe'))
            with patch.object(verifier.subprocess, 'check_output', return_value='binary:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n'):
                self.assertEqual(len(verifier.inventory(app)['binaries']), 2)
                unknown = app / 'Contents/MacOS/unknown'
                unknown.write_bytes(bytes.fromhex('cffaedfe'))
                with self.assertRaisesRegex(RuntimeError, 'inventory mismatch'):
                    verifier.inventory(app)
                unknown.unlink()
                notice.write_text('tampered')
                with self.assertRaisesRegex(RuntimeError, 'integrity failure'):
                    verifier.inventory(app)


if __name__ == '__main__':
    unittest.main()
