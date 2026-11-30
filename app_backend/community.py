"""Local bridge. The WebView never sees cloud tokens, signed URLs or private session data in a draft."""
import base64
import hashlib
import hmac
import json
import os
import re
import sqlite3
import secrets
import threading
from contextlib import closing
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request
from uuid import UUID, uuid4

from app_core.app_version import app_version
from app_core.paths import resources
from app_core.community_config import validate_public_config
from app_core.community_auth import CommunityError, DriverAuth, open_request
from app_core.lap_exchange import MAX_PACKAGE_BYTES, encode_lap, external_session

# Historical constant names and domain retained for existing clients/cache keys.
# The historical staging host is the single production deployment.
STAGING = "https://phasta-api-staging.up.railway.app"
STAGING_AUTH0_DOMAIN = "dev-e4jaljp35ei04tn3.us.auth0.com"
STAGING_NATIVE_CLIENT = "hkK047Zrgr6jqUBpghajgtc5reH1UEPx"
# Public circuits seeded by the server catalog migration (phasta-cloud), available
# on a new Mac offline. Keep in sync with the server seeds.
STAGING_CIRCUITS = (
    ("pomposa", "Pomposa", "pomposa-k2", "K2"),
    ("rim", "RIM", "rim-sport", "sport"),
    ("rus", "RUS", "rus-right", "right"),
)


SERVER_ERRORS = {
    "Account is suspended from the community": "Аккаунт заблокирован в сообществе.",
    "Account deletion is in progress or this login has been revoked": "Аккаунт удаляется или этот сеанс входа отозван.",
    "Account deletion provider is not configured": "Удаление аккаунта ещё не настроено на сервере.",
    "Account deletion is not configured": "Удаление аккаунта ещё не настроено на сервере.",
    "Account deletion already requested on another device": "Удаление уже запрошено на другом устройстве.",
    "Daily report limit reached": "Достигнут дневной лимит жалоб.",
    "Block limit reached": "Достигнут лимит блокировок.",
    "Publication limit reached (100 active or recent drafts)": "Достигнут лимит публикаций: 100 активных или созданных за сутки.",
    "Cloud service temporarily unavailable": "Облачный сервис временно недоступен.",
    "Identity provider temporarily unavailable": "Провайдер входа временно недоступен.",
    "This login has been revoked": "Сеанс входа отозван. Войдите повторно.",
    "A valid driver access token is required": "Сеанс входа истёк. Войдите повторно.",
    "Publication not found": "Публикация больше не доступна.",
    "Published lap not found": "Опубликованный круг больше не доступен.",
    "Only the publication owner can change it": "Изменить публикацию может только её автор.",
    "Publication has been withdrawn": "Публикация снята.",
    "Cannot block yourself": "Нельзя заблокировать свой аккаунт.",
    "Invalid deletion receipt": "Неверная квитанция удаления.",
    "Deletion receipt not found": "Квитанция удаления не найдена.",
    "Unknown circuit configuration": "Этой конфигурации нет в каталоге.",
    "Request ID already used with a different selection": "Этот запрос уже использован с другим выбором кругов.",
    "Object cleanup temporarily unavailable": "Очистка хранилища пока не завершена. Повторите позже.",
    "Upload all selected laps before completing the draft": "Загрузите все выбранные круги и повторите публикацию.",
    "Lap package does not match the manifest": "Пакет круга не соответствует описанию загрузки.",
    "Invalid lap package": "Некорректный пакет круга.",
    "Lap number does not match the manifest": "Номер круга не соответствует описанию загрузки.",
    "Unexpected lap package size": "Некорректный размер пакета круга.",
    "Request too large": "Запрос превышает допустимый размер."
}

# The server answers 426 "Client update required" if the client version is below MIN_CLIENT_VERSION
# (phasta-cloud, cloud/client_version.py). Clients without X-Phasta-Version are treated as outdated.
UPDATE_REQUIRED = "Client update required"
UPDATE_MESSAGE = "Нужно обновить Phasta: эта версия больше не поддерживается сервисом сообщества."


def client_headers():
    """Running app version for the cloud; unknown values are not sent."""
    info = app_version()
    headers = {}
    if info["version"]:
        headers["X-Phasta-Version"] = info["version"]
        headers["User-Agent"] = "Phasta/" + info["version"]
    if info["build"]:
        headers["X-Phasta-Build"] = info["build"]
    return headers


def update_details(payload):
    """Minimum version and HTTPS update URL from the 426 response; everything else is dropped."""
    details = {}
    minimum = payload.get("min_version")
    if isinstance(minimum, str) and re.fullmatch(r"\d{1,4}(?:\.\d{1,4}){0,2}", minimum):
        details["min_version"] = minimum
    url = payload.get("update_url")
    if isinstance(url, str) and len(url) <= 2048:
        parts = urlsplit(url)
        if parts.scheme == "https" and parts.hostname and not parts.username and not parts.password:
            details["update_url"] = url
    return details


def valid_catalog(data):
    def named(item):
        return isinstance(item, dict) and all(isinstance(item.get(key), str) and item[key] for key in ("id", "name"))

    return isinstance(data, dict) and isinstance(data.get("tracks"), list) and all(
        named(track) and isinstance(track.get("configurations"), list) and all(map(named, track["configurations"]))
        for track in data["tracks"]
    )


def request(method, url, *, body=None, token=None, binary=False, limit=4*1024*1024, timeout=30, headers=None):
    headers = dict(headers or {})
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = "application/octet-stream" if binary else "application/json"
        if not binary:
            body = json.dumps(body, allow_nan=False).encode()
    try:
        with open_request(Request(url, method=method, headers=headers, data=body), timeout) as response:
            raw = response.read(limit + 1)
    except HTTPError as exc:
        payload = {}
        if not binary:
            try:
                payload = json.loads(exc.read(4096))
            except ValueError:
                pass
        exc.close()
        payload = payload if isinstance(payload, dict) else {}
        detail = payload.get("detail")
        if exc.code == 426 and detail == UPDATE_REQUIRED:
            raise CommunityError(UPDATE_MESSAGE, 426, code="upgrade_required", details=update_details(payload)) from None
        raise CommunityError(SERVER_ERRORS.get(detail, detail) if isinstance(detail, str) else
                             f"Сервис обмена вернул ошибку {exc.code}.", exc.code) from None
    except (OSError, URLError):
        raise CommunityError("Сервис обмена недоступен. Проверьте подключение и повторите попытку.") from None
    if len(raw) > limit:
        raise CommunityError("Ответ сервиса превышает допустимый размер.", 502)
    try:
        return raw if binary else json.loads(raw) if raw else {}
    except (ValueError, UnicodeError):
        raise CommunityError("Сервис вернул некорректный ответ.", 502) from None


class Community:
    def __init__(self, library, *, base=None, auth=None, native_browser=None, keychain=None, native_apple=None):
        self.library = library
        path = library.paths.root / "community.json"
        bundled = resources() / "community-public.json"
        settings = validate_public_config(json.loads(bundled.read_text())) if bundled.is_file() else {}
        if path.exists():
            settings.update(validate_public_config(json.loads(path.read_text())))
        self.base = (base or os.environ.get("PHASTA_API_URL") or settings.get("api_url") or STAGING).rstrip("/")
        parts = urlsplit(self.base)
        if (parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname == "127.0.0.1")) or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
            raise ValueError("Некорректный адрес сервиса сообщества")
        self.deletion_lock = threading.RLock()
        self.deletion_file = library.paths.root / "community-deletion.json"
        if auth is None:
            staging = self.base == STAGING
            auth = DriverAuth.from_domain(os.environ.get("AUTH0_DOMAIN", settings.get("domain", STAGING_AUTH0_DOMAIN if staging else "")),
                                  os.environ.get("AUTH0_CLIENT_ID", settings.get("client_id", STAGING_NATIVE_CLIENT if staging else "")),
                                  apple_enabled=settings.get("apple_enabled", False),
                                  audience=settings.get("audience", "https://api.phasta.local"),
                                  native_browser=native_browser if settings.get("native_auth") is True else None,
                                  keychain=keychain, native_apple=native_apple)
        self.auth = auth
        self.pending_db = library.paths.root / "community-requests.sqlite"

    def remote(self, method, path, **kwargs):
        try:
            headers = {**client_headers(), **kwargs.pop("headers", {})}
            return request(method, self.base + "/v1/" + path, headers=headers, **kwargs)
        except CommunityError as exc:
            if exc.status == 401 and kwargs.get("token"):
                self.auth.invalidate_access()
            raise

    def tracks(self):
        suffix = "" if self.base == STAGING else "-" + hashlib.sha256(self.base.encode()).hexdigest()[:16]
        cache = self.library.paths.cache / ("community-tracks" + suffix + ".sqlite")
        try:
            data = self.remote("GET", "tracks", timeout=6)
            if not valid_catalog(data):
                raise ValueError("invalid catalog")
        except (CommunityError, ValueError) as exc:
            if getattr(exc, "code", None) == "upgrade_required":
                raise  # Don't hide "update required" behind the catalog cache.
            warning = str(exc) if isinstance(exc, CommunityError) else "Сервис вернул некорректный каталог трасс."
            if cache.is_file():
                try:
                    with closing(sqlite3.connect(cache)) as db:
                        row = db.execute("SELECT data FROM catalog WHERE id=1").fetchone()
                    if row and valid_catalog(saved := json.loads(row[0])):
                        return {"tracks": saved["tracks"], "source": "cached", "warning": warning}
                except (sqlite3.Error, ValueError):
                    pass
            tracks = [{"id": tid, "name": track, "configurations": [{"id": cid, "name": layout}]}
                      for tid, track, cid, layout in STAGING_CIRCUITS]
            return {"tracks": tracks, "source": "bundled", "warning": warning}
        try:
            with closing(sqlite3.connect(cache)) as db, db:
                db.execute("CREATE TABLE IF NOT EXISTS catalog(id INTEGER PRIMARY KEY, data TEXT NOT NULL)")
                db.execute("INSERT OR REPLACE INTO catalog VALUES (1, ?)", (json.dumps(data),))
        except sqlite3.Error:
            pass  # A read-only or full disk must not hide the online catalog.
        return data

    def signed(self, method, url, body=None):
        parts = urlsplit(url)
        local_test = (urlsplit(self.base).hostname == "127.0.0.1" and parts.hostname == "127.0.0.1")
        if (parts.scheme != "https" and not local_test) or not parts.hostname or parts.username or parts.password:
            raise CommunityError("Некорректная ссылка на пакет.", 502)
        return request(method, url, body=body, binary=True, limit=MAX_PACKAGE_BYTES)

    def publish(self, form):
        session = form["session_id"]
        if not re.fullmatch(r"[a-f0-9]{64}", session):
            raise ValueError("Некорректный идентификатор сессии")
        numbers = form["laps"]
        if (not isinstance(numbers, list) or not 1 <= len(numbers) <= 32 or
            any(type(n) != int or n < 1 for n in numbers) or len(set(numbers)) != len(numbers)):
            raise ValueError("Выберите от 1 до 32 разных полных кругов")
        nickname = form["nickname"].strip()
        if not 1 <= len(nickname) <= 64:
            raise ValueError("Укажите публичный ник длиной до 64 символов")
        token = self.auth.token()
        packets = {n: encode_lap(self.library.sample(f"{session}:{n}")) for n in sorted(numbers)}
        manifest = dict(configuration_id=form["configuration_id"], nickname=nickname, laps=[
            dict(lap=n, size=len(blob), sha256=hashlib.sha256(blob).hexdigest()) for n, blob in packets.items()])
        # The cloud authenticates the token. Its subject only partitions this local retry cache.
        try:
            payload = token.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
            owner = [claims["iss"], claims["sub"]]
        except (IndexError, ValueError, KeyError, TypeError):
            raise CommunityError("Провайдер не выдал токен для API Phasta.", 401) from None
        signature = hashlib.sha256(json.dumps([self.base, owner, session, manifest], sort_keys=True).encode()).hexdigest()
        with sqlite3.connect(self.pending_db) as db:
            db.execute("CREATE TABLE IF NOT EXISTS requests(signature TEXT PRIMARY KEY, request_id TEXT, publication TEXT)")
            db.execute("INSERT OR IGNORE INTO requests VALUES (?, ?, NULL)", (signature, str(UUID(form["request_id"]))))
            manifest["request_id"] = db.execute("SELECT request_id FROM requests WHERE signature=?", (signature,)).fetchone()[0]
        try:
            draft = self.remote("POST", "drafts", body=manifest, token=token)
        except CommunityError as exc:
            if exc.status != 410:
                raise
            # Another device withdrew the old publication. Start the requested new one.
            with sqlite3.connect(self.pending_db) as db:
                db.execute("UPDATE requests SET request_id=?, publication=NULL WHERE signature=? AND request_id=?",
                           (str(uuid4()), signature, manifest["request_id"]))
                manifest["request_id"] = db.execute("SELECT request_id FROM requests WHERE signature=?", (signature,)).fetchone()[0]
            draft = self.remote("POST", "drafts", body=manifest, token=token)
        publication = str(UUID(draft["id"]))
        if not draft["published"]:
            for upload in draft["uploads"]:
                self.signed("PUT", upload["url"], packets[upload["lap"]])
            self.remote("POST", f"drafts/{publication}/complete", body={}, token=self.auth.token())
        with sqlite3.connect(self.pending_db) as db:
            db.execute("UPDATE requests SET publication=? WHERE signature=?", (publication, signature))
        return {"id": publication, "published": True}

    def deletion_status(self):
        with self.deletion_lock:
            if not self.deletion_file.exists():
                return {"state": "none"}
            saved = json.loads(self.deletion_file.read_text())
            if saved["base"] != self.base:
                raise CommunityError("Удаление запрошено на другом сервере. Верните прежнюю настройку сервиса.", 409)
            try:
                result = self.remote("GET", "account/deletions/" + saved["request_id"],
                                     headers={"X-Deletion-Receipt": saved["receipt"]})
            except CommunityError as exc:
                if exc.status == 404:
                    # Request may not have reached the server. Never infer completion.
                    return {"state": "unconfirmed"}
                raise
            if result.get("state") in ("pending", "complete"):
                self.auth.logout()
            if result.get("state") == "complete":
                if self.pending_db.exists():
                    with sqlite3.connect(self.pending_db) as db:
                        db.execute("DELETE FROM requests")
                self.deletion_file.unlink()
            return result

    def delete_account(self):
        with self.deletion_lock:
            if self.deletion_file.exists():
                result = self.deletion_status()
                if result["state"] != "unconfirmed":
                    return result
            token = self.auth.token()
            if not self.deletion_file.exists():
                saved = {"base": self.base, "request_id": str(uuid4()), "receipt": secrets.token_urlsafe(32)}
                # Persist recovery capability BEFORE sending an irreversible request.
                fd = os.open(self.deletion_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as file:
                    json.dump(saved, file)
                    file.flush()
                    os.fsync(file.fileno())
            saved = json.loads(self.deletion_file.read_text())
            result = self.remote("DELETE", "account", body={key:saved[key] for key in ("request_id", "receipt")}, token=token)
            if result.get("state") in ("pending", "complete"):
                self.auth.logout()
            return self.deletion_status()

    def route(self, method, path, query, body):
        params = parse_qs(query)
        if method == "GET" and path == "auth":
            return {**self.auth.status(), "deletion_pending": self.deletion_file.exists()}
        if method == "GET" and path == "policy":
            return self.remote("GET", "policy", timeout=6)
        if method == "DELETE" and path == "account":
            if body.get("confirmed") is not True:
                raise ValueError("Подтвердите удаление аккаунта")
            return self.delete_account()
        if method == "GET" and path == "account/deletion":
            return self.deletion_status()
        if method == "DELETE" and path == "blocks":
            return self.remote(method, "blocks", token=self.auth.token())
        match = re.fullmatch(r"publications/([a-f0-9-]+)/(?P<action>reports|block)", path)
        if method == "POST" and match:
            publication = str(UUID(match[1]))
            return self.remote(method, f"publications/{publication}/{match['action']}", body=body, token=self.auth.token())
        if method == "POST" and path == "login":
            return self.auth.login(body.get("provider"))
        if method == "POST" and path == "logout":
            return self.auth.logout()
        if method == "GET" and path == "tracks":
            return self.tracks()
        if method == "GET" and path == "publications":
            target = "publications?" + urlencode({"configuration_id": params["configuration_id"][0]})
            return self.remote(method, target, token=self.auth.token(False))
        if method == "POST" and path == "publish":
            return self.publish(body)
        if method == "DELETE" and path.startswith("publications/"):
            publication = str(UUID(path.removeprefix("publications/")))
            self.remote(method, "publications/" + publication, token=self.auth.token())
            if self.pending_db.exists():
                with sqlite3.connect(self.pending_db) as db:
                    db.execute("DELETE FROM requests WHERE publication=?", (publication,))
            return {"deleted": publication}
        if method == "GET" and path == "external":
            publication = str(UUID(params["publication_id"][0]))
            lap = int(params["lap"][0])
            item = self.remote(method, f"publications/{publication}/laps/{lap}", token=self.auth.token(False))
            blob = self.signed("GET", item["url"])
            if not hmac.compare_digest(hashlib.sha256(blob).hexdigest(), item["sha256"]):
                raise CommunityError("Контрольная сумма пакета не совпала.", 502)
            result = external_session(blob, publication, item["nickname"])
            if result["laps"][0]["lap"] != lap:
                raise CommunityError("Получен другой круг.", 502)
            return result
        raise KeyError("Маршрут сообщества не найден")
