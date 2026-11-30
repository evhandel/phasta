import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError

from app_backend.community import Community
from app_core.community_auth import CommunityError, DriverAuth


class AccountBridgeTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.local = self.root / 'library.sqlite'
        self.local.write_bytes(b'local recording library')
        self.auth = Mock()
        self.auth.token.return_value = 'access'
        self.bridge = Community(SimpleNamespace(paths=SimpleNamespace(root=self.root,cache=self.root)), auth=self.auth)
        self.bridge.remote = Mock()

    def test_lost_response_resumes_without_access_token_and_keeps_library(self):
        self.bridge.remote.side_effect = CommunityError('connection lost')
        with self.assertRaises(CommunityError):
            self.bridge.delete_account()
        receipt = json.loads(self.bridge.deletion_file.read_text())
        self.assertGreaterEqual(len(receipt['receipt']),43)
        self.assertEqual(self.bridge.deletion_file.stat().st_mode & 0o777,0o600)
        self.auth.token.side_effect = CommunityError('expired',401)
        self.bridge.remote.side_effect = None
        self.bridge.remote.return_value = {'state':'pending'}
        self.assertEqual(self.bridge.delete_account(),{'state':'pending'})
        self.auth.logout.assert_called_once()
        self.bridge.remote.return_value = {'state':'complete'}
        self.assertEqual(self.bridge.deletion_status(),{'state':'complete'})
        self.assertFalse(self.bridge.deletion_file.exists())
        self.assertEqual(self.local.read_bytes(),b'local recording library')

    def test_unconfirmed_and_provider_failure_are_not_success(self):
        self.bridge.remote.side_effect = CommunityError('offline')
        with self.assertRaises(CommunityError):
            self.bridge.delete_account()
        self.bridge.remote.side_effect = CommunityError('unknown receipt',404)
        self.assertEqual(self.bridge.deletion_status(),{'state':'unconfirmed'})
        self.assertTrue(self.bridge.deletion_file.exists())
        self.auth.logout.assert_not_called()
        with self.assertRaises(ValueError):
            self.bridge.route('DELETE','account','',{})

    def test_catalog_does_not_bypass_blocks_when_refresh_fails(self):
        self.auth.token.side_effect = CommunityError('provider offline')
        with self.assertRaises(CommunityError):
            self.bridge.route('GET','publications','configuration_id=rim-sport',{})
        self.bridge.remote.assert_not_called()

    def test_new_server_has_no_staging_credentials(self):
        with patch('app_backend.community.DriverAuth.from_domain') as auth:
            Community(self.bridge.library,base='https://service.invalid')
        self.assertEqual(auth.call_args.args, ('',''))


class AuthFailureTests(unittest.TestCase):
    def driver(self):
        store = Mock()
        store.read.return_value = 'refresh'
        return DriverAuth('https://provider.invalid','client',store)

    def test_unavailable_provider_keeps_refresh_and_local_logout_works(self):
        driver = self.driver()
        with patch('app_core.community_auth.open_request',side_effect=URLError('offline')) as request:
            self.assertFalse(driver.status()['authenticated'])
            driver.store.delete.assert_not_called()
            self.assertEqual(driver.logout(), {'authenticated': False})
        driver.store.delete.assert_called_once()
        self.assertIsNone(driver.access)
        revoke, timeout = request.call_args.args
        self.assertEqual(revoke.full_url, 'https://provider.invalid/oauth/revoke')
        self.assertLessEqual(timeout, 5)

    def test_invalid_grant_clears_refresh_and_access(self):
        import io
        driver = self.driver()
        driver.access, driver.expiry = 'expired', 0
        error = HTTPError('https://provider.invalid/oauth/token',400,'bad',{},io.BytesIO(b'{"error":"invalid_grant"}'))
        with patch('app_core.community_auth.open_request',side_effect=error):
            with self.assertRaises(CommunityError) as result:
                driver.token()
        self.assertEqual(result.exception.status,401)
        driver.store.delete.assert_called_once()
        self.assertIsNone(driver.access)

    def test_apple_is_the_only_provider(self):
        # Sign in with Google was removed on 2026-11-30; apple_enabled no longer affects anything.
        driver = self.driver()
        driver.store.read.return_value = None
        self.assertEqual(driver.status()['providers'],['apple'])
        with self.assertRaises(CommunityError) as caught:
            driver.login('google')
        self.assertEqual(caught.exception.status,422)

class NativeAuthTests(unittest.TestCase):
    def test_native_pkce_apple_callback_state_and_logout(self):
        import threading
        import time
        from urllib.parse import parse_qs, urlsplit, urlencode
        from app_core.community_auth import NATIVE_CALLBACK
        events = []
        opened = threading.Event()
        def browser(url, attempt):
            events.append((url,attempt))
            opened.set()
        store = Mock()
        store.read.return_value = None
        driver = DriverAuth('https://provider.invalid','native',store,
                            apple_enabled=True,native_browser=browser)
        driver.exchange = Mock(return_value='access')
        self.assertTrue(driver.login('apple')['pending'])
        self.assertTrue(opened.wait(2))
        fields = parse_qs(urlsplit(events[0][0]).query)
        self.assertEqual(fields['connection'],['apple'])
        self.assertEqual(fields['redirect_uri'],[NATIVE_CALLBACK])
        self.assertEqual(fields['prompt'],['login'])
        attempt = events[0][1]
        driver.native_callback(NATIVE_CALLBACK+'?state=wrong&code=bad',attempt)
        self.assertFalse(driver.native_event.is_set())
        driver.native_callback(NATIVE_CALLBACK+'?'+urlencode({'state':attempt,'code':'valid'}),attempt)
        deadline = time.monotonic()+2
        while driver.attempt and time.monotonic()<deadline:
            time.sleep(.01)
        self.assertIsNone(driver.attempt)
        self.assertEqual(driver.exchange.call_args.args[0]['code'],'valid')
        self.assertEqual(driver.exchange.call_args.args[0]['redirect_uri'],NATIVE_CALLBACK)
        driver.logout()
        store.delete.assert_called_once()


class NativeAppleTests(unittest.TestCase):
    """System Sign in with Apple sheet: authorization code -> Auth0 Token Exchange."""

    def driver(self, apple):
        store = Mock()
        store.read.return_value = None
        return DriverAuth('https://provider.invalid','native',store,apple_enabled=True,
                          native_browser=Mock(),native_apple=apple)

    def wait_done(self, driver):
        import time
        deadline = time.monotonic()+2
        while driver.attempt and time.monotonic()<deadline:
            time.sleep(.01)
        self.assertIsNone(driver.attempt)

    def test_default_login_uses_native_sheet_and_token_exchange(self):
        import threading
        from app_core.community_auth import APPLE_CODE, TOKEN_EXCHANGE
        calls, opened = [], threading.Event()
        def apple(show, attempt):
            calls.append((show, attempt))
            if show: opened.set()
        driver = self.driver(apple)
        driver.exchange = Mock(return_value='access')
        self.assertTrue(driver.status()['native_apple'])
        self.assertTrue(driver.login()['pending'])  # the primary method is Apple
        self.assertTrue(opened.wait(2))
        attempt = calls[0][1]
        driver.native_browser.assert_not_called()
        driver.apple_result('stale','foreign')
        self.assertFalse(driver.native_event.is_set())
        driver.apple_result(attempt,'apple-code')
        self.wait_done(driver)
        fields = driver.exchange.call_args.args[0]
        self.assertEqual(fields['grant_type'],TOKEN_EXCHANGE)
        self.assertEqual(fields['subject_token_type'],APPLE_CODE)
        self.assertEqual(fields['subject_token'],'apple-code')
        self.assertEqual(fields['scope'],'openid offline_access')
        self.assertNotIn('nonce',fields)
        self.assertEqual(calls[-1],(False,attempt))

    def test_cancel_and_failure_report_errors_without_exchange(self):
        import threading
        for error, message in (('canceled','Вход отменён'),('failed','Не удалось войти через Apple')):
            opened = threading.Event()
            attempts = []
            def apple(show, attempt):
                attempts.append(attempt)
                if show: opened.set()
            driver = self.driver(apple)
            driver.exchange = Mock()
            driver.login('apple')
            self.assertTrue(opened.wait(2))
            driver.apple_result(attempts[0],'',error)
            self.wait_done(driver)
            driver.exchange.assert_not_called()
            self.assertIn(message,driver.status()['error'])

    def test_web_apple_without_native_sheet(self):
        driver = self.driver(None)
        self.assertFalse(driver.status()['native_apple'])
        self.assertEqual(driver.status()['providers'],['apple'])
        import time
        self.assertTrue(driver.login()['pending'])  # without the sheet: the Auth0 web window with connection=apple
        deadline = time.monotonic()+2
        while not driver.native_browser.called and time.monotonic()<deadline:
            time.sleep(.01)
        url = driver.native_browser.call_args_list[0].args[0]
        driver.logout()
        self.assertIn('connection=apple', url)

    def test_token_exchange_requires_refresh_token(self):
        from app_core.community_auth import TOKEN_EXCHANGE
        driver = self.driver(Mock())
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        with patch('app_core.community_auth.open_request', return_value=response), \
             patch('app_core.community_auth.json.load', return_value={'access_token':'a','token_type':'Bearer','expires_in':60}):
            with self.assertRaises(CommunityError):
                driver.exchange({'grant_type':TOKEN_EXCHANGE,'subject_token':'x'})


class PublicConfigurationTests(unittest.TestCase):
    def test_bundle_config_rejects_secrets_and_insecure_urls(self):
        from app_core.community_config import validate_public_config
        self.assertEqual(validate_public_config({}),{})
        for invalid in ({'client_secret':'never bundle'}, {'api_url':'http://server.invalid'},
                        {'api_url':'https://user:secret@server.invalid'}, {'apple_enabled':'true'}):
            with self.assertRaises(ValueError):
                validate_public_config(invalid)
        self.assertEqual(validate_public_config({'api_url':'https://server.invalid','apple_enabled':False})['apple_enabled'],False)
