"""PrivacyInfo.xcprivacy: a valid plist with only the keys and codes Apple expects.

Code table: developer.apple.com/documentation/bundleresources/app-privacy-configuration/
nsprivacyaccessedapitypes/nsprivacyaccessedapitype (checked 2026-11-23). A code that is not
in the table, or an empty reasons list, makes the manifest invalid (TN3181).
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
# Codes for third-party SDKs only; the app must not declare them.
SDK_ONLY = {'0A2A.1', 'C56D.1'}
TOP_LEVEL = {'NSPrivacyTracking', 'NSPrivacyTrackingDomains', 'NSPrivacyCollectedDataTypes', 'NSPrivacyAccessedAPITypes'}


class PrivacyManifest(unittest.TestCase):
    def setUp(self):
        self.manifest = plistlib.loads(MANIFEST.read_bytes())

    @unittest.skipUnless(shutil.which('plutil'), 'plutil exists only on macOS')
    def test_plutil_lint(self):
        subprocess.run(['plutil', '-lint', str(MANIFEST)], check=True, capture_output=True)

    def test_keys_and_reason_codes(self):
        self.assertLessEqual(set(self.manifest), TOP_LEVEL)
        self.assertIs(self.manifest['NSPrivacyTracking'], False)
        self.assertNotIn('NSPrivacyTrackingDomains', self.manifest)  # the key is forbidden when false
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
        # Any change to the contents goes together with updating the audit in docs/MAC_APP_STORE_CHECKLIST.md.
        declared = {entry['NSPrivacyAccessedAPIType']: sorted(entry['NSPrivacyAccessedAPITypeReasons'])
                    for entry in self.manifest['NSPrivacyAccessedAPITypes']}
        self.assertEqual(declared, {'NSPrivacyAccessedAPICategoryFileTimestamp': ['3B52.1', 'C617.1'],
                                    'NSPrivacyAccessedAPICategorySystemBootTime': ['35F9.1']})


if __name__ == '__main__':
    unittest.main()
