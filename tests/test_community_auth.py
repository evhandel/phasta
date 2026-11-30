import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from socketserver import BaseRequestHandler, TCPServer
import ssl
import subprocess
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

from app_core.community_auth import AUDIENCE, CALLBACK, CommunityError, DriverAuth, callback_page, open_request


class MemoryKeychain:
    def __init__(self):
        self.refresh = None

    def read(self):
        return self.refresh

    def write(self, refresh):
        self.refresh = refresh

    def delete(self):
        self.refresh = None


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        fields = {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()}
        self.server.authorization = fields
        self.send_response(302)
        self.send_header("Location", CALLBACK + "?" + urlencode({"state": fields["state"], "code": "once"}))
        self.end_headers()

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"])).decode()
        if self.path == "/oauth/revoke":
            self.server.revoked = getattr(self.server, "revoked", []) + [(self.headers.get("Content-Type"), json.loads(raw))]
            self.send_response(getattr(self.server, "revoke_status", 200))
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        fields = {k: v[0] for k,v in parse_qs(raw).items()}
        accepted = False
        if fields["grant_type"] == "authorization_code":
            challenge = base64.urlsafe_b64encode(hashlib.sha256(fields["code_verifier"].encode()).digest()).decode().rstrip("=")
            accepted = fields["code"] == "once" and challenge == self.server.authorization["code_challenge"] and fields["redirect_uri"] == CALLBACK
        elif fields["grant_type"] == "refresh_token":
            accepted = fields["refresh_token"] == "r1"
        self.send_response(200 if accepted else 403)
        self.end_headers()
        self.wfile.write(json.dumps(dict(access_token="A", token_type="Bearer", expires_in=3600,
                                       refresh_token="r1" if fields["grant_type"] == "authorization_code" else "r2")
                                    if accepted else {"error": "invalid_grant"}).encode())


class AuthTests(unittest.TestCase):
    def test_untrusted_catalog_certificate_is_rejected(self):
        with TemporaryDirectory() as temp:
            cert, key = Path(temp) / "cert.pem", Path(temp) / "key.pem"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                            "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                            "-out", cert, "-keyout", key], check=True, capture_output=True)
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            with TCPServer(("127.0.0.1", 0), BaseRequestHandler) as server:
                server.socket = tls.wrap_socket(server.socket, server_side=True)
                threading.Thread(target=server.serve_forever, daemon=True).start()
                try:
                    with self.assertRaises(URLError) as error:
                        open_request(Request(f"https://127.0.0.1:{server.server_address[1]}/v1/tracks"), 5)
                    self.assertIsInstance(error.exception.reason, ssl.SSLCertVerificationError)
                finally:
                    server.shutdown()

    def test_pkce_callback_refresh_rotation_and_logout(self):
        provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        self.addCleanup(provider.server_close)
        self.addCleanup(provider.shutdown)
        issuer = f"http://127.0.0.1:{provider.server_port}"
        store = MemoryKeychain()
        results = []
        def browser(url):
            def navigate():
                try:
                    urlopen(CALLBACK + "?state=wrong&code=bad", timeout=5)
                except HTTPError as error:
                    results.append(error.code)
                    error.close()
                with urlopen(url, timeout=5) as response:
                    results.append(response.status)
            threading.Thread(target=navigate, daemon=True).start()

        driver = DriverAuth(issuer, "native", store, browser)
        self.assertTrue(driver.login()["pending"])
        deadline = time.monotonic() + 8
        while driver.status()["pending"] and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue(driver.status()["authenticated"], driver.status())
        self.assertEqual(results,[400,200])
        self.assertEqual(store.refresh, "r1")
        for key, value in dict(response_type="code", code_challenge_method="S256", redirect_uri=CALLBACK,
                               audience=AUDIENCE, connection="apple", scope="openid offline_access").items():
            self.assertEqual(provider.authorization[key], value)
        restored = DriverAuth(issuer, "native", store)
        self.assertEqual(restored.token(), "A")
        self.assertEqual(store.refresh, "r2")
        restored.logout()
        self.assertIsNone(store.read())
        self.assertEqual(provider.revoked, [("application/json", {"client_id": "native", "token": "r2"})])
        with self.assertRaises(CommunityError):
            restored.token()

    def start_provider(self, revoke_status=200):
        provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        provider.revoke_status = revoke_status
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        self.addCleanup(provider.server_close)
        self.addCleanup(provider.shutdown)
        return provider

    def test_logout_revokes_refresh_token_and_ignores_provider_errors(self):
        for status in (200, 400, 401, 503):
            with self.subTest(status=status):
                provider = self.start_provider(status)
                store = MemoryKeychain()
                store.write("secret-refresh")
                driver = DriverAuth(f"http://127.0.0.1:{provider.server_port}", "native", store)
                driver.access, driver.expiry = "A", time.monotonic() + 3600
                with self.assertNoLogs(level="DEBUG"):
                    self.assertEqual(driver.logout(), {"authenticated": False})
                self.assertIsNone(store.read())
                self.assertIsNone(driver.access)
                self.assertEqual(provider.revoked, [("application/json", {"client_id": "native", "token": "secret-refresh"})])
                self.assertEqual(driver.revoke("secret-refresh"), status == 200)

    def test_logout_is_local_when_provider_is_unreachable(self):
        with TCPServer(("127.0.0.1", 0), BaseRequestHandler) as closed:
            port = closed.server_address[1]  # the port is released on leaving the with block
        store = MemoryKeychain()
        store.write("secret-refresh")
        driver = DriverAuth(f"http://127.0.0.1:{port}", "native", store)
        started = time.monotonic()
        with self.assertNoLogs(level="DEBUG"):
            self.assertEqual(driver.logout(), {"authenticated": False})
        self.assertLess(time.monotonic() - started, 6)
        self.assertIsNone(store.read())
        self.assertFalse(driver.status()["authenticated"])

    def test_logout_without_refresh_or_keychain_does_not_call_provider(self):
        class BrokenKeychain(MemoryKeychain):
            def read(self):
                raise CommunityError("Связка ключей macOS не ответила.")
        provider = self.start_provider()
        issuer = f"http://127.0.0.1:{provider.server_port}"
        for store in (MemoryKeychain(), BrokenKeychain()):
            store.refresh = None if type(store) is MemoryKeychain else "kept"
            DriverAuth(issuer, "native", store).logout()
            self.assertIsNone(store.refresh)
        self.assertFalse(hasattr(provider, "revoked"))

    def test_unconfigured_guest(self):
        auth = DriverAuth.from_domain("", "")
        self.assertFalse(auth.status()["configured"])
        self.assertIsNone(auth.token(False))
        with self.assertRaises(CommunityError):
            auth.login()

    def test_callback_page_defaults_to_english(self):
        self.assertIn("return to Phasta", callback_page(True))
        self.assertIn("return to Phasta", callback_page(True, "en-US,en;q=0.9,ru;q=0.8"))
        self.assertIn("вернуться в Phasta", callback_page(True, "ru-RU,ru;q=0.9,en;q=0.8"))
        self.assertEqual("Invalid sign-in callback.", callback_page(False, "de-DE"))
