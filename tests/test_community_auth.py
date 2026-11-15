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

from app_core.community_auth import AUDIENCE, CALLBACK, CommunityError, DriverAuth, open_request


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
        fields = {k: v[0] for k,v in parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode()).items()}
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
                               audience=AUDIENCE, connection="google-oauth2", scope="openid offline_access").items():
            self.assertEqual(provider.authorization[key], value)
        restored = DriverAuth(issuer, "native", store)
        self.assertEqual(restored.token(), "A")
        self.assertEqual(store.refresh, "r2")
        restored.logout()
        self.assertIsNone(store.read())
        with self.assertRaises(CommunityError):
            restored.token()

    def test_unconfigured_guest(self):
        auth = DriverAuth.from_domain("", "")
        self.assertFalse(auth.status()["configured"])
        self.assertIsNone(auth.token(False))
        with self.assertRaises(CommunityError):
            auth.login()
