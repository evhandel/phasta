"""Native OAuth public client. Only the refresh token survives process exit."""
import base64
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
NATIVE_CALLBACK = "io.github.evhandel.phasta://auth/callback"
REVOKE_TIMEOUT = 5  # «Выйти» не должен надолго зависать без сети
# Нативный «Вход с Apple»: код авторизации Apple обменивается на токены Auth0
# (Native Social Login, Token Exchange). Нужен Device Settings → Native Social Login.
TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange"
APPLE_CODE = "http://auth0.com/oauth/token-type/apple-authz-code"


class CommunityError(Exception):
    # code/details — машинно-читаемая причина для интерфейса (например, upgrade_required).
    def __init__(self, message, status=503, *, code=None, details=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.details = details or {}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def open_request(request, timeout=30):
    # Security.framework uses the roots trusted by this Mac, including managed CAs.
    context = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    return build_opener(HTTPSHandler(context=context), NoRedirect()).open(request, timeout=timeout)


def callback_page(valid, accept_language=""):
    # Страница открывается в системном браузере, где язык приложения неизвестен:
    # русский только при русском первом языке браузера, иначе английский по умолчанию.
    russian = accept_language.strip().lower().startswith("ru")
    if not valid:
        return "Неверный ответ входа." if russian else "Invalid sign-in callback."
    return ("Можно закрыть эту вкладку и вернуться в Phasta." if russian
            else "You can close this tab and return to Phasta.")


class MemoryStore:
    """Без нативной оболочки (проверки, CLI) refresh token живёт только до выхода."""

    def __init__(self):
        self.value = None

    def read(self):
        return self.value

    def write(self, token):
        self.value = token

    def delete(self):
        self.value = None


class KeychainItem:
    """Запись связки ключей; сами вызовы Security выполняет Swift-оболочка (KeychainStore.swift)."""

    def __init__(self, bridge, account):
        self.bridge, self.account = bridge, account

    def read(self):
        return self.bridge.keychain("read", self.account)

    def write(self, token):
        self.bridge.keychain("write", self.account, token)

    def delete(self):
        self.bridge.keychain("delete", self.account)


class DriverAuth:
    def __init__(self, issuer, client_id, store=None, browser=None, *, apple_enabled=False, audience=AUDIENCE, native_browser=None,
                 keychain=None, native_apple=None):
        self.native_browser = native_browser
        # native_apple(True/False, attempt): открыть/закрыть системный лист Sign in with Apple
        # в оболочке; есть только у сборок с правом com.apple.developer.applesignin.
        self.native_apple = native_apple if apple_enabled is True else None
        self.native_reply = None
        self.native_error = ""
        self.native_event = threading.Event()
        self.apple_enabled = apple_enabled is True
        self.audience = audience
        self.issuer, self.client_id = issuer.rstrip("/"), client_id
        self.configured = bool(issuer and client_id)
        self.store = store
        if self.configured and store is None:
            account = f"{self.issuer}|{client_id}|{self.audience}"
            self.store = KeychainItem(keychain, account) if keychain else MemoryStore()
        self.browser = browser or (lambda url: subprocess.run(
            ["/usr/bin/open", url], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        self.lock = threading.RLock()
        self.access, self.expiry = None, 0
        self.attempt, self.error = None, ""

    @classmethod
    def from_domain(cls, domain, client_id, **kwargs):
        if domain and not re.fullmatch(r"[a-zA-Z0-9.-]+", domain):
            raise ValueError("Некорректный Auth0 Domain")
        return cls("https://" + domain if domain else "", client_id, **kwargs)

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
            if fields["grant_type"] == TOKEN_EXCHANGE:
                # Код ошибки Auth0 не секретен и помогает отличить настройку tenant от сбоя Apple.
                from app_core.diagnostics import ERRORS
                ERRORS.record("sign-in", f"Apple token exchange failed: HTTP {exc.code} {code[:64]}")
            if exc.code >= 500 or exc.code == 429:
                raise CommunityError("Не удалось связаться с провайдером входа.") from None
            self.access, self.expiry = None, 0
            raise CommunityError("Авторизация не удалась. Войдите повторно.", 401) from None
        except (URLError, OSError, ValueError):
            raise CommunityError("Не удалось связаться с провайдером входа.") from None
        if (not isinstance(result, dict) or not isinstance(result.get("access_token"), str) or
                not 1 <= len(result["access_token"]) <= 16384 or str(result.get("token_type", "")).lower() != "bearer" or
                type(result.get("expires_in", 60)) is not int or not 1 <= result.get("expires_in", 60) <= 86400 or
                (result.get("refresh_token") is not None and not isinstance(result["refresh_token"], str))):
            raise CommunityError("Провайдер вернул некорректный ответ.", 401)
        if result.get("refresh_token"):
            self.store.write(result["refresh_token"])
        elif fields["grant_type"] in ("authorization_code", TOKEN_EXCHANGE):
            raise CommunityError("Auth0 не выдал refresh token. Проверьте Allow Offline Access.", 401)
        self.access = result["access_token"]
        self.expiry = time.monotonic() + int(result.get("expires_in", 60))
        return self.access

    def invalidate_access(self):
        with self.lock:
            self.access, self.expiry = None, 0

    def token(self, required=True):
        with self.lock:
            if self.access and self.expiry > time.monotonic() + 10:
                return self.access
            refresh = self.store.read() if self.configured else None
            if refresh:
                return self.exchange({"grant_type": "refresh_token", "refresh_token": refresh})
            if required:
                raise CommunityError("Для публикации войдите в аккаунт.", 401)
            return None

    def providers(self):
        # Первый — основной способ входа («Войти и опубликовать» использует его).
        return (["apple"] if self.apple_enabled else []) + ["google"]

    def status(self):
        with self.lock:
            providers = self.providers()
            try:
                active = bool(self.token(False))
            except CommunityError as exc:
                return dict(providers=providers, configured=self.configured, authenticated=False, pending=False, error=str(exc))
            return dict(providers=providers, configured=self.configured, authenticated=active,
                        pending=bool(self.attempt), error=self.error, native_apple=bool(self.native_apple))

    def login(self, provider=None):
        provider = provider or self.providers()[0]
        if provider not in self.providers():
            raise CommunityError("Этот способ входа ещё не настроен.", 422)
        with self.lock:
            if not self.configured:
                raise CommunityError("Вход ожидает настройки Auth0.", 503)
            if self.attempt:
                return {"pending": True}
            if provider == "apple" and self.native_apple:
                return self.login_apple()
            if self.native_browser:
                return self.login_native(provider)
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
                    self.wfile.write(callback_page(valid, self.headers.get("Accept-Language", "")).encode())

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
                redirect_uri=CALLBACK, audience=self.audience, scope="openid offline_access", connection="apple" if provider == "apple" else "google-oauth2",
                prompt="login",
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

    def native_callback(self, callback, attempt):
        with self.lock:
            if not self.attempt or attempt != self.attempt or not self.native_browser:
                return
            parts = urlsplit(callback)
            params = parse_qs(parts.query)
            valid = (parts.scheme == "io.github.evhandel.phasta" and parts.netloc == "auth" and
                     parts.path == "/callback" and params.get("state") == [self.attempt])
            if callback and not valid:
                return
            self.native_reply = params.get("code", [""])[0] if valid else ""
            self.native_event.set()

    def apple_result(self, attempt, code="", error=""):
        """Ответ оболочки на системный лист Apple: код авторизации или причина отказа."""
        with self.lock:
            if not self.attempt or attempt != self.attempt or not self.native_apple:
                return
            self.native_reply = code if isinstance(code, str) and 1 <= len(code) <= 4096 else ""
            self.native_error = error if error in ("canceled", "failed") else ""
            self.native_event.set()

    def login_apple(self):
        state = secrets.token_urlsafe(32)
        self.attempt, self.error, self.native_reply, self.native_error = state, "", None, ""
        self.native_event.clear()

        def run():
            try:
                self.native_apple(True, state)
                self.native_event.wait(300)
                with self.lock:
                    if self.attempt != state:
                        return
                    if not self.native_reply:
                        raise CommunityError("Не удалось войти через Apple. Повторите попытку." if self.native_error == "failed"
                                             else "Вход отменён или время ожидания истекло.", 401)
                    # Без nonce и без имени/почты: Phasta запрашивает у Apple только вход.
                    self.exchange(dict(grant_type=TOKEN_EXCHANGE, subject_token=self.native_reply,
                                       subject_token_type=APPLE_CODE, audience=self.audience,
                                       scope="openid offline_access"))
            except Exception as exc:
                with self.lock:
                    if self.attempt == state:
                        self.error = str(exc) if isinstance(exc, CommunityError) else "Не удалось открыть окно входа Apple."
            finally:
                with self.lock:
                    if self.attempt == state:
                        self.attempt = None
                try:
                    self.native_apple(False, state)  # закрыть лист, если он ещё открыт
                except Exception:
                    pass
        threading.Thread(target=run, daemon=True).start()
        return {"pending": True}

    def login_native(self, provider):
        state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        self.attempt, self.error, self.native_reply = state, "", None
        self.native_event.clear()
        url = self.issuer + "/authorize?" + urlencode(dict(response_type="code", client_id=self.client_id,
            redirect_uri=NATIVE_CALLBACK, audience=self.audience, scope="openid offline_access",
            connection="apple" if provider == "apple" else "google-oauth2", prompt="login",
            state=state, code_challenge=challenge, code_challenge_method="S256"))

        def run():
            try:
                self.native_browser(url, state)
                self.native_event.wait(180)
                with self.lock:
                    if self.attempt != state:
                        return
                    if not self.native_reply:
                        raise CommunityError("Вход отменён или время ожидания истекло.", 401)
                    self.exchange(dict(grant_type="authorization_code", code=self.native_reply,
                                       redirect_uri=NATIVE_CALLBACK, code_verifier=verifier))
            except Exception as exc:
                with self.lock:
                    if self.attempt == state:
                        self.error = str(exc) if isinstance(exc, CommunityError) else "Не удалось открыть окно входа."
            finally:
                with self.lock:
                    if self.attempt == state:
                        self.attempt = None
                self.native_browser(None, state)
        threading.Thread(target=run, daemon=True).start()
        return {"pending": True}

    def revoke(self, refresh):
        """Отзывает refresh token в Auth0 (POST /oauth/revoke, публичный клиент без секрета).

        Лучшее усилие: сеть, 4xx/5xx и любые иные ошибки игнорируются — локальный выход
        уже выполнен. Токен уходит только в тело запроса к issuer и нигде не журналируется.
        """
        try:
            request = Request(self.issuer + "/oauth/revoke", headers={"Content-Type": "application/json"},
                              data=json.dumps({"client_id": self.client_id, "token": refresh}).encode())
            with open_request(request, REVOKE_TIMEOUT) as response:
                response.read(4096)
            return True
        except HTTPError as exc:
            exc.close()
        except Exception:
            pass
        return False

    def logout(self):
        refresh = None
        try:
            with self.lock:
                # Memory/active callbacks are revoked even if the Keychain operation fails.
                self.attempt, self.access, self.error = None, None, ""
                self.expiry = 0
                self.native_event.set()
                if self.store:
                    try:
                        refresh = self.store.read()
                    except Exception:
                        refresh = None  # Нет доступа к Keychain: отзывать нечего, локальный выход продолжается.
                    self.store.delete()
                return {"authenticated": False}
        finally:
            # Сеть — вне блокировки, чтобы статус и новый вход не ждали таймаута.
            if isinstance(refresh, str) and refresh:
                self.revoke(refresh)
