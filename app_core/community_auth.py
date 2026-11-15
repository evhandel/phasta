"""Native OAuth public client. Only the refresh token survives process exit."""
import base64
import ctypes as ct
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import re
import secrets
import ssl
import subprocess
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

import truststore

CALLBACK = "http://127.0.0.1:43821/callback"
AUDIENCE = "https://api.phasta.local"


class CommunityError(Exception):
    def __init__(self, message, status=503):
        super().__init__(message)
        self.status = status


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def open_request(request, timeout=30):
    # Security.framework uses the roots trusted by this Mac, including managed CAs.
    context = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    return build_opener(HTTPSHandler(context=context), NoRedirect()).open(request, timeout=timeout)


class Keychain:
    def __init__(self, account):
        self.account = account.encode()
        self.service = b"org.local.lapscope.phasta.refresh"
        self.security = ct.CDLL("/System/Library/Frameworks/Security.framework/Security")
        self.cf = ct.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")

    def _access(self, operation, value=None):
        lib = self.security
        args = (None, len(self.service), self.service, len(self.account), self.account)
        length, data, item = ct.c_uint32(), ct.c_void_p(), ct.c_void_p()
        read = operation == "read"
        status = lib.SecKeychainFindGenericPassword(*args, ct.byref(length) if read else None,
                        ct.byref(data) if read else None, ct.byref(item))
        try:
            if status == -25300:  # errSecItemNotFound
                if operation != "write":
                    return None
                status = lib.SecKeychainAddGenericPassword(*args, len(value), value, None)
            elif status == 0:
                if read:
                    return ct.string_at(data, length.value).decode()
                if operation == "write":
                    status = lib.SecKeychainItemModifyAttributesAndData(item, None, len(value), value)
                else:
                    status = lib.SecKeychainItemDelete(item)
            if status:
                raise CommunityError(f"Ошибка доступа к связке ключей macOS ({status})")
        finally:
            if data.value:
                lib.SecKeychainItemFreeContent(None, data)
            if item.value:
                self.cf.CFRelease(item)

    def read(self):
        return self._access("read")

    def write(self, token):
        self._access("write", token.encode())

    def delete(self):
        self._access("delete")


class DriverAuth:
    def __init__(self, issuer, client_id, store=None, browser=None):
        self.issuer, self.client_id = issuer.rstrip("/"), client_id
        self.configured = bool(issuer and client_id)
        self.store = store
        if self.configured and store is None:
            self.store = Keychain(f"{self.issuer}|{client_id}|{AUDIENCE}")
        self.browser = browser or (lambda url: subprocess.run(
            ["/usr/bin/open", url], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        self.lock = threading.RLock()
        self.access, self.expiry = None, 0
        self.attempt, self.error = None, ""

    @classmethod
    def from_domain(cls, domain, client_id):
        if domain and not re.fullmatch(r"[a-zA-Z0-9.-]+", domain):
            raise ValueError("Некорректный Auth0 Domain")
        return cls("https://" + domain if domain else "", client_id)

    def exchange(self, fields):
        try:
            req = Request(self.issuer + "/oauth/token", data=urlencode(
                dict(fields, client_id=self.client_id)).encode())
            with open_request(req, 15) as response:
                result = json.load(response)
        except HTTPError as exc:
            try:
                code = json.loads(exc.read(4096)).get("error", "")
            except ValueError:
                code = ""
            exc.close()
            if code == "invalid_grant" and fields["grant_type"] == "refresh_token":
                self.store.delete()
            raise CommunityError("Авторизация не удалась. Войдите через Google повторно.", 401) from None
        except (URLError, OSError, ValueError):
            raise CommunityError("Не удалось связаться с провайдером входа.") from None
        if not result.get("access_token") or str(result.get("token_type", "")).lower() != "bearer":
            raise CommunityError("Провайдер вернул некорректный ответ.", 401)
        if result.get("refresh_token"):
            self.store.write(result["refresh_token"])
        elif fields["grant_type"] == "authorization_code":
            raise CommunityError("Auth0 не выдал refresh token. Проверьте Allow Offline Access.", 401)
        self.access = result["access_token"]
        self.expiry = time.monotonic() + int(result.get("expires_in", 60))
        return self.access

    def token(self, required=True):
        with self.lock:
            if self.access and self.expiry > time.monotonic() + 10:
                return self.access
            refresh = self.store.read() if self.configured else None
            if refresh:
                return self.exchange({"grant_type": "refresh_token", "refresh_token": refresh})
            if required:
                raise CommunityError("Для публикации войдите через Google.", 401)
            return None

    def status(self):
        with self.lock:
            try:
                active = bool(self.token(False))
            except CommunityError as exc:
                return dict(configured=self.configured, authenticated=False, pending=False, error=str(exc))
            return dict(configured=self.configured, authenticated=active,
                        pending=bool(self.attempt), error=self.error)

    def login(self):
        with self.lock:
            if not self.configured:
                raise CommunityError("Вход через Google ожидает настройки Auth0.", 503)
            if self.attempt:
                return {"pending": True}
            state = secrets.token_urlsafe(32)
            verifier = secrets.token_urlsafe(48)
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
            auth = self
            class Callback(BaseHTTPRequestHandler):
                def log_message(self, *_):
                    pass

                def do_GET(self):
                    parts = urlsplit(self.path)
                    params = parse_qs(parts.query)
                    valid = (self.headers.get("Host") == "127.0.0.1:43821" and
                             parts.path == "/callback" and len(params.get("state", [])) == 1 and
                             secrets.compare_digest(params["state"][0].encode(), state.encode()))
                    self.send_response(200 if valid else 400)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Referrer-Policy", "no-referrer")
                    self.end_headers()
                    if valid:
                        self.server.reply = params.get("code", [""])[0]
                    self.wfile.write(("Вернитесь в Phasta." if valid else "Invalid callback").encode())

                def setup(self):
                    super().setup()
                    self.connection.settimeout(3)

            try:
                server = HTTPServer(("127.0.0.1", 43821), Callback)
            except OSError:
                raise CommunityError("Порт входа 43821 занят. Закройте другой сеанс входа.") from None
            server.timeout = .25
            server.reply = None
            self.attempt, self.error = state, ""
            url = self.issuer + "/authorize?" + urlencode(dict(response_type="code", client_id=self.client_id,
                redirect_uri=CALLBACK, audience=AUDIENCE, scope="openid offline_access", connection="google-oauth2",
                state=state, code_challenge=challenge, code_challenge_method="S256"))

            def run():
                try:
                    deadline = time.monotonic() + 180
                    self.browser(url)
                    while self.attempt == state and server.reply is None and time.monotonic() < deadline:
                        server.handle_request()
                    with auth.lock:
                        if auth.attempt != state:
                            return
                        if not server.reply:
                            raise CommunityError("Вход отменён или время ожидания истекло.", 401)
                        auth.exchange(dict(grant_type="authorization_code", code=server.reply,
                                           redirect_uri=CALLBACK, code_verifier=verifier))
                except Exception as exc:
                    with auth.lock:
                        if auth.attempt == state:
                            auth.error = str(exc) if isinstance(exc, CommunityError) else "Не удалось открыть системный браузер."
                finally:
                    server.server_close()
                    with auth.lock:
                        if auth.attempt == state:
                            auth.attempt = None
            threading.Thread(target=run, daemon=True).start()
            return {"pending": True}

    def logout(self):
        with self.lock:
            if self.store:
                self.store.delete()
            self.attempt, self.access, self.error = None, None, ""
            return {"authenticated": False}
