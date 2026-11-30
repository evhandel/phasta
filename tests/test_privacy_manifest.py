"""PrivacyInfo.xcprivacy: валидный plist только с ключами и кодами, которые ожидает Apple.

Таблица кодов — developer.apple.com/documentation/bundleresources/app-privacy-configuration/
nsprivacyaccessedapitypes/nsprivacyaccessedapitype (сверено 23.11.2026). Код, которого нет
в таблице, или пустой список причин делает манифест недействительным (TN3181).
"""
from pathlib import Path
import plistlib
import shutil
import subprocess
import unittest

MANIFEST = Path(__file__).resolve().parents[1] / 'packaging/macos/PrivacyInfo.xcprivacy'
REASONS = {
    'NSPrivacyAccessedAPICategoryFileTimestamp': {'DDA9.1', 'C617.1', '3B52.1', '0A2A.1'},
    'NSPrivacyAccessedAPICategorySystemBootTime': {'35F9.1', '8FFB.1', '3D61.1'},
    'NSPrivacyAccessedAPICategoryDiskSpace': {'85F4.1', 'E174.1', '7D9E.1', 'B728.1'},
    'NSPrivacyAccessedAPICategoryActiveKeyboards': {'3EC4.1', '54BD.1'},
    'NSPrivacyAccessedAPICategoryUserDefaults': {'CA92.1', '1C8F.1', 'C56D.1', 'AC6B.1'},
}
# Коды только для сторонних SDK — приложению их объявлять нельзя.
SDK_ONLY = {'0A2A.1', 'C56D.1'}
TOP_LEVEL = {'NSPrivacyTracking', 'NSPrivacyTrackingDomains', 'NSPrivacyCollectedDataTypes', 'NSPrivacyAccessedAPITypes'}


class PrivacyManifest(unittest.TestCase):
    def setUp(self):
        self.manifest = plistlib.loads(MANIFEST.read_bytes())

    @unittest.skipUnless(shutil.which('plutil'), 'plutil есть только в macOS')
    def test_plutil_lint(self):
        subprocess.run(['plutil', '-lint', str(MANIFEST)], check=True, capture_output=True)

    def test_keys_and_reason_codes(self):
        self.assertLessEqual(set(self.manifest), TOP_LEVEL)
        self.assertIs(self.manifest['NSPrivacyTracking'], False)
        self.assertNotIn('NSPrivacyTrackingDomains', self.manifest)  # при false ключ запрещён
        entries = self.manifest['NSPrivacyAccessedAPITypes']
        self.assertTrue(entries)
        categories = [entry['NSPrivacyAccessedAPIType'] for entry in entries]
        self.assertEqual(len(categories), len(set(categories)))
        for entry in entries:
            self.assertEqual(set(entry), {'NSPrivacyAccessedAPIType', 'NSPrivacyAccessedAPITypeReasons'})
            reasons = entry['NSPrivacyAccessedAPITypeReasons']
            self.assertTrue(reasons)
            self.assertLessEqual(set(reasons), REASONS[entry['NSPrivacyAccessedAPIType']] - SDK_ONLY)

    def test_declared_use_matches_audit(self):
        # Изменение состава — только вместе с обновлением аудита в docs/MAC_APP_STORE_CHECKLIST.md.
        declared = {entry['NSPrivacyAccessedAPIType']: sorted(entry['NSPrivacyAccessedAPITypeReasons'])
                    for entry in self.manifest['NSPrivacyAccessedAPITypes']}
        self.assertEqual(declared, {'NSPrivacyAccessedAPICategoryFileTimestamp': ['3B52.1', 'C617.1'],
                                    'NSPrivacyAccessedAPICategorySystemBootTime': ['35F9.1']})


if __name__ == '__main__':
    unittest.main()
