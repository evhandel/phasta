"""Local bridge. The WebView never sees cloud tokens, signed URLs or private session data in a draft."""
import base64
import hashlib
import hmac
import json
import os
import re
import sqlite3
from contextlib import closing
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request
from uuid import UUID, uuid4

from app_core.community_auth import CommunityError, DriverAuth, open_request
from app_core.lap_exchange import MAX_PACKAGE_BYTES, encode_lap, external_session

STAGING = "https://phasta-api-staging.up.railway.app"
STAGING_AUTH0_DOMAIN = "dev-e4jaljp35ei04tn3.us.auth0.com"
STAGING_NATIVE_CLIENT = "hkK047Zrgr6jqUBpghajgtc5reH1UEPx"
# Public circuits seeded by the staging migration, available on a new Mac offline.
STAGING_CIRCUITS = (
    ("pomposa", "Pomposa", "pomposa-k2", "K2"),
    ("rim", "RIM", "rim-sport", "sport"),
    ("rus", "RUS", "rus-right", "right"),
)


def valid_catalog(data):
    def named(item):
        return isinstance(item, dict) and all(isinstance(item.get(key), str) and item[key] for key in ("id", "name"))

    return isinstance(data, dict) and isinstance(data.get("tracks"), list) and all(
        named(track) and isinstance(track.get("configurations"), list) and all(map(named, track["configurations"]))
        for track in data["tracks"]
    )


def request(method, url, *, body=None, token=None, binary=False, limit=4*1024*1024, timeout=30):
    headers = {}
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
        detail = None
        if not binary:
            try:
                detail = json.loads(exc.read(4096)).get("detail")
            except ValueError:
                pass
        exc.close()
        raise CommunityError(detail if isinstance(detail, str) else
                             f"Сервис обмена вернул ошибку {exc.code}.", exc.code) from None
    except (OSError, URLError):
        raise CommunityError("Сервис обмена недоступен. Проверьте подключение и повторите попытку.") from None
    if len(raw) > limit:
        raise CommunityError("Ответ сервиса превышает допустимый размер.", 502)
    return raw if binary else json.loads(raw) if raw else {}


class Community:
    def __init__(self, library, *, base=STAGING, auth=None):
        self.library = library
        self.base = base.rstrip("/")
        if auth is None:
            path = library.paths.root / "community.json"
            settings = json.loads(path.read_text()) if path.exists() else {}
            auth = DriverAuth.from_domain(os.environ.get("AUTH0_DOMAIN", settings.get("domain", STAGING_AUTH0_DOMAIN)),
                                  os.environ.get("AUTH0_CLIENT_ID", settings.get("client_id", STAGING_NATIVE_CLIENT)))
        self.auth = auth
        self.pending_db = library.paths.root / "community-requests.sqlite"

    def remote(self, method, path, **kwargs):
        return request(method, self.base + "/v1/" + path, **kwargs)

    def tracks(self):
        if self.base != STAGING:
            return self.remote("GET", "tracks")
        cache = self.library.paths.cache / "community-tracks.sqlite"
        try:
            data = self.remote("GET", "tracks", timeout=6)
            if not valid_catalog(data):
                raise ValueError("invalid catalog")
        except (CommunityError, ValueError) as exc:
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

    def route(self, method, path, query, body):
        params = parse_qs(query)
        if method == "GET" and path == "auth":
            return self.auth.status()
        if method == "POST" and path == "login":
            return self.auth.login()
        if method == "POST" and path == "logout":
            return self.auth.logout()
        if method == "GET" and path == "tracks":
            return self.tracks()
        if method == "GET" and path == "publications":
            target = "publications?" + urlencode({"configuration_id": params["configuration_id"][0]})
            try:
                token = self.auth.token(False)
            except CommunityError:
                token = None
            try:
                return self.remote(method, target, token=token)
            except CommunityError as exc:
                if exc.status == 401:
                    return self.remote(method, target)
                raise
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
            item = self.remote(method, f"publications/{publication}/laps/{lap}")
            blob = self.signed("GET", item["url"])
            if not hmac.compare_digest(hashlib.sha256(blob).hexdigest(), item["sha256"]):
                raise CommunityError("Контрольная сумма пакета не совпала.", 502)
            result = external_session(blob, publication, item["nickname"])
            if result["laps"][0]["lap"] != lap:
                raise CommunityError("Получен другой круг.", 502)
            return result
        raise KeyError("Маршрут сообщества не найден")
