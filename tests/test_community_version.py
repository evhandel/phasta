"""Client version for the cloud and the "update required" response (426 from phasta-cloud)."""
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError

from app_backend.community import UPDATE_MESSAGE, Community, CommunityError, client_headers, update_details

VERSION = {'version': '0.3.3', 'build': '12', 'source': 'bundle'}


def reply(body=b'{}'):
    response = MagicMock()
    response.__enter__.return_value.read.return_value = body
    return response


def refused(payload, code=426):
    return HTTPError('https://cloud.invalid/v1/tracks', code, 'Upgrade Required', {}, io.BytesIO(json.dumps(payload).encode()))


class CommunityVersionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        paths = SimpleNamespace(root=Path(directory.name), cache=Path(directory.name))
        self.bridge = Community(SimpleNamespace(paths=paths), base='https://cloud.invalid', auth=object())
        version = patch('app_backend.community.app_version', return_value=dict(VERSION))
        version.start()
        self.addCleanup(version.stop)

    def test_headers_describe_the_running_app_and_skip_unknown_values(self):
        self.assertEqual(client_headers(), {'X-Phasta-Version': '0.3.3', 'User-Agent': 'Phasta/0.3.3', 'X-Phasta-Build': '12'})
        with patch('app_backend.community.app_version', return_value={'version': '0.3.3', 'build': None, 'source': 'checkout'}):
            self.assertEqual(client_headers(), {'X-Phasta-Version': '0.3.3', 'User-Agent': 'Phasta/0.3.3'})
        with patch('app_backend.community.app_version', return_value={'version': None, 'build': None, 'source': 'unknown'}):
            self.assertEqual(client_headers(), {})

    def test_cloud_calls_send_the_version_but_signed_storage_urls_do_not(self):
        with patch('app_backend.community.open_request', return_value=reply()) as opened:
            self.bridge.remote('GET', 'blocks', token='driver', headers={'X-Deletion-Receipt': 'r'})
            sent = opened.call_args.args[0]
            self.assertEqual(sent.full_url, 'https://cloud.invalid/v1/blocks')
            self.assertEqual(sent.get_header('X-phasta-version'), '0.3.3')
            self.assertEqual(sent.get_header('X-phasta-build'), '12')
            self.assertEqual(sent.get_header('User-agent'), 'Phasta/0.3.3')
            self.assertEqual(sent.get_header('Authorization'), 'Bearer driver')
            self.assertEqual(sent.get_header('X-deletion-receipt'), 'r')
            self.bridge.signed('PUT', 'https://storage.invalid/draft?signature=x', body=b'lap')
            self.assertIsNone(opened.call_args.args[0].get_header('X-phasta-version'))

    def test_426_becomes_upgrade_required_with_safe_details(self):
        payload = {'detail': 'Client update required', 'min_version': '0.4.0', 'update_url': 'https://apps.apple.com/app/id1'}
        with patch('app_backend.community.open_request', side_effect=refused(payload)):
            with self.assertRaises(CommunityError) as caught:
                self.bridge.remote('GET', 'publications')
        self.assertEqual((str(caught.exception), caught.exception.status, caught.exception.code),
                         (UPDATE_MESSAGE, 426, 'upgrade_required'))
        self.assertEqual(caught.exception.details, {'min_version': '0.4.0', 'update_url': 'https://apps.apple.com/app/id1'})
        self.assertEqual(update_details({'min_version': 'latest', 'update_url': 'http://example.com'}), {})
        self.assertEqual(update_details({'update_url': 'https://user:pass@example.com'}), {})
        # Another 426 or another error gives an ordinary message without a code.
        with patch('app_backend.community.open_request', side_effect=refused({'detail': 'Something else'})):
            with self.assertRaises(CommunityError) as other:
                self.bridge.remote('GET', 'publications')
        self.assertIsNone(other.exception.code)

    def test_catalog_cache_does_not_hide_upgrade_required(self):
        live = {'tracks': [{'id': 'rim', 'name': 'RIM', 'configurations': [{'id': 'rim-sport', 'name': 'sport'}]}]}
        with patch('app_backend.community.open_request', return_value=reply(json.dumps(live).encode())):
            self.assertEqual(self.bridge.route('GET', 'tracks', '', {}), live)
        with patch('app_backend.community.open_request', side_effect=refused({'detail': 'Client update required'})):
            with self.assertRaises(CommunityError) as caught:
                self.bridge.route('GET', 'tracks', '', {})
        self.assertEqual(caught.exception.code, 'upgrade_required')
        with patch('app_backend.community.open_request', side_effect=refused({'detail': 'Cloud service temporarily unavailable'}, 503)):
            self.assertEqual(self.bridge.route('GET', 'tracks', '', {})['source'], 'cached')


if __name__ == '__main__':
    unittest.main()
