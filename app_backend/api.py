"""Authenticated loopback API. Native-approved filesystem paths never enter HTTP."""
import hmac
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import sys
import threading
from .community import Community, CommunityError
from socketserver import TCPServer
from urllib.parse import quote, unquote, urlsplit

from app_core.app_version import app_version
from app_core.diagnostics import ERRORS, build_report, library_snapshot, new_report_id, worker_logs
from app_core.paths import resources
from app_core.library import SCHEMA_VERSION
from app_core.viewer_page import render_app_viewer

# The bundled asset allowlist has fixed types. Python's system MIME database
# probes /etc/apache2/mime.types, which is outside the macOS App Sandbox.
ASSET_TYPES = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.ico': 'image/vnd.microsoft.icon', '.ttf': 'font/ttf',
}


# Header for HTML (/, /viewer, restart page, export). The pages set a
# stricter <meta> CSP and the policies intersect; there is only one external host here:
# tiles and metadata of the ArcGIS satellite imagery in the viewer. Fonts are bundled (web/fonts).
HTML_CSP = ("default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: https://ibasemaps-api.arcgis.com; connect-src 'self' https://ibasemaps-api.arcgis.com; "
            "font-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")


def executable_stamp(path):
    try:
        current = path.stat()
        return (current.st_dev, current.st_ino, current.st_mtime_ns)
    except OSError:
        return None


class LoopbackServer(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer resolves its name with getfqdn(), which can block in
        # macOS mDNS permission handling. A numeric loopback has no DNS need.
        TCPServer.server_bind(self)
        self.server_name = '127.0.0.1'
        self.server_port = self.server_address[1]


class API:
    def __init__(self, library, jobs, service, token):
        self.library, self.jobs, self.service, self.token = library, jobs, service, token
        self.community = None
        self.app_version = app_version()  # fixed at startup, before a possible bundle replacement
        self.diagnostic_reports = {}  # id -> text of the latest "Report a problem" previews
        self.diagnostics_lock = threading.Lock()
        executable = Path(sys.executable).resolve() if getattr(sys, 'frozen', False) else None
        launched = executable_stamp(executable) if executable else None
        community_lock = threading.Lock()
        api = self
        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'
            server_version = 'Phasta'

            def log_message(self, *args):
                pass  # URL query and auth material must never reach logs.

            def send(self, code, body, content_type='application/json; charset=utf-8'):
                if not isinstance(body, bytes):
                    body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode('utf-8')
                self.send_response(code)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Cache-Control', 'no-store')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.send_header('Referrer-Policy', 'no-referrer')
                self.send_header('X-Frame-Options', 'DENY')
                if content_type.startswith('text/html'):
                    self.send_header('Content-Security-Policy', HTML_CSP)
                self.end_headers()
                self.wfile.write(body)

            def error(self, code, message, status=400, details=None):
                self.send(status, {'error': {'code': code, 'message': message, **(details or {})}})

            def original(self, session_id):
                stream, name = api.library.original_file(session_id)
                with stream:
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/octet-stream')
                    self.send_header('Content-Length', str(os.fstat(stream.fileno()).st_size))
                    self.send_header('Content-Disposition', "attachment; filename=\"recording" + Path(name).suffix.lower() + "\"; filename*=UTF-8''" + quote(name, safe=''))
                    self.send_header('Cache-Control', 'no-store')
                    self.send_header('X-Content-Type-Options', 'nosniff')
                    self.end_headers()
                    while block := stream.read(1024 * 1024):
                        self.wfile.write(block)

            def authorized(self):
                port = self.server.server_address[1]
                expected_host = '127.0.0.1:' + str(port)
                if self.headers.get('Host') != expected_host:
                    self.error('invalid_host', 'Недопустимый Host', 403)
                    return False
                origin = self.headers.get('Origin')
                if origin is not None and origin != 'http://' + expected_host:
                    self.error('invalid_origin', 'Недопустимый Origin', 403)
                    return False
                cookie = SimpleCookie()
                try:
                    cookie.load(self.headers.get('Cookie', ''))
                    value = cookie['lapscope_session'].value if 'lapscope_session' in cookie else ''
                except Exception:
                    value = ''
                if not hmac.compare_digest(value.encode('utf-8'), api.token.encode('utf-8')):
                    self.error('unauthorized', 'Требуется сессия приложения', 401)
                    return False
                return True

            def body(self):
                if self.headers.get('Transfer-Encoding'):
                    raise ValueError('Transfer-Encoding не поддерживается')
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 <= length <= 1024 * 1024:
                    raise ValueError('Запрос слишком велик')
                data = json.loads(self.rfile.read(length) or b'{}')
                if not isinstance(data, dict):
                    raise ValueError('Ожидался JSON object')
                return data

            def route(self, method):
                if not self.authorized():
                    self.close_connection = True
                    return
                path = unquote(urlsplit(self.path).path)
                try:
                    # The freezer reads code from disk on later imports. After a
                    # manual bundle replacement, only finish outstanding jobs and quit.
                    if executable and path != '/api/v1/jobs' and executable_stamp(executable) != launched:
                        english = api.library.settings().get('language') == 'en'
                        message = ('Phasta was updated. Quit with ⌘Q and reopen the app to continue.'
                                   if english else 'Phasta обновилась. Выйди через ⌘Q и открой приложение снова.')
                        if path in ('/', '/viewer'):
                            page = '<!doctype html><meta charset="utf-8"><title>Phasta</title><main><h1>Phasta</h1><p>' + message + '</p></main>'
                            return self.send(409, page.encode('utf-8'), 'text/html; charset=utf-8')
                        return self.error('restart_required', message, 409)
                    if path.startswith('/api/v1/community/'):
                        with community_lock:
                            if api.community is None:
                                api.community = Community(api.library, native_browser=getattr(api, "community_browser", None),
                                                          keychain=getattr(api, "native_keychain", None),
                                                          native_apple=getattr(api, "community_apple", None))
                        result = api.community.route(method, path.removeprefix('/api/v1/community/'),
                                     urlsplit(self.path).query, self.body() if method != 'GET' else {})
                        return self.send(200, result)
                    if path == '/api/v1/tracks' and method == 'GET':
                        return self.send(200, api.library.tracks())
                    if path == '/api/v1/tracks/braking-markers' and method == 'POST':
                        return self.send(200, api.library.braking_markers(self.body()))
                    if path == '/api/v1/track-configurations' and method == 'POST':
                        return self.send(200, api.library.create_track_configuration(self.body()))
                    if match := re.fullmatch(r'/api/v1/track-configurations/([a-f0-9]{32})(?:/(versions|merge|move|recalculate))?', path):
                        if method == 'GET' and not match[2]:
                            return self.send(200, api.library.track_configuration(match[1]))
                        if method == 'PUT' and not match[2]:
                            return self.send(200, api.library.rename_track_configuration(match[1], self.body()))
                        if method == 'DELETE' and not match[2]:
                            return self.send(200, api.library.delete_track_configuration(match[1], self.body()))
                        if method == 'POST' and match[2] == 'versions':
                            return self.send(200, api.library.save_sector_version(match[1], self.body()))
                        if method == 'POST' and match[2] == 'merge':
                            return self.send(200, api.library.merge_track_configuration(match[1], self.body()))
                        if method == 'POST' and match[2] == 'move':
                            return self.send(200, api.library.move_track_configuration(match[1], self.body()))
                        if method == 'POST' and match[2] == 'recalculate':
                            # Recompute all sessions following the current version after a layout change:
                            # one job per session, like "Recompute sectors" on the session page.
                            if self.body():
                                raise ValueError('Пересчёт секторов не принимает параметры')
                            jobs = []
                            for session_id in api.library.following_sessions(match[1]):
                                jobs.append(api.jobs.submit('sectors', lambda cancel, update, session_id=session_id:
                                    api.library.recalculate_sectors(session_id, cancel, update), session_id=session_id))
                            return self.send(202, {'jobs': jobs})
                    if method == 'POST' and (match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})/sectors/recalculate', path)):
                        if self.body():
                            raise ValueError('Пересчёт секторов не принимает параметры')
                        session_id = match[1]
                        if not api.library.session_sectors(session_id)['version']:
                            raise ValueError('Выберите разметку секторов перед пересчётом')
                        job = api.jobs.submit('sectors', lambda cancel, update:
                            api.library.recalculate_sectors(session_id, cancel, update), session_id=session_id)
                        return self.send(202, {'job': job})
                    if match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})/(sectors|sector-reference)', path):
                        if method == 'GET':
                            return self.send(200, api.library.session_sectors(match[1]) if match[2] == 'sectors'
                                             else api.library.sector_reference(match[1]))
                        if method == 'PUT' and match[2] == 'sectors':
                            return self.send(200, api.library.update_session_sectors(match[1], self.body()))
                    if method == 'GET':
                        if path == '/api/v1/health':
                            # version/build come from the running bundle's Info.plist (see app_core/app_version.py).
                            return self.send(200, {'ok': True, 'protocol': 1, 'schema': SCHEMA_VERSION,
                                                   'version': api.app_version['version'], 'build': api.app_version['build']})
                        if path == '/api/v1/support':
                            from app_core.support import public_pages, support_contact
                            return self.send(200, {**support_contact(), 'pages': public_pages()})
                        if match := re.fullmatch(r'/api/v1/diagnostics/([a-f0-9]{32})', path):
                            return self.diagnostic_file(match[1])
                        if path == '/api/v1/sessions':
                            return self.send(200, {'sessions': api.library.sessions()})
                        if path == '/api/v1/catalogs':
                            return self.send(200, api.library.catalogs())
                        if path == '/api/v1/demo':
                            # Demo package preview for the empty-library row; does not add a session.
                            from app_core import demo_session
                            info = demo_session.preview()
                            if info is None:
                                raise FileNotFoundError('Демо-сессия не входит в эту сборку')
                            return self.send(200, info)
                        if match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})/original', path):
                            return self.original(match[1])
                        if match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})', path):
                            return self.send(200, {'session': api.library.describe(api.library.row(match[1]))})
                        if path == '/api/v1/jobs':
                            return self.send(200, {'jobs': api.library.jobs()})
                        if path == '/api/v1/settings':
                            return self.send(200, api.library.settings())
                        if path == '/api/v1/network':
                            from app_core.device_service import network_info
                            return self.send(200, network_info())
                        if match := re.fullmatch(r'/api/v1/jobs/([a-f0-9]+)', path):
                            job = next((job for job in api.library.jobs() if job['id'] == match[1]), None)
                            if job is None:
                                raise KeyError('Задание не найдено')
                            return self.send(200, job)
                        if match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})/(laps|payload)', path):
                            return self.send(200, api.library.metadata(match[1]) if match[2] == 'laps' else api.library.payload(match[1]))
                        if match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})/common-start-source', path):
                            return self.send(200, api.library.common_start_source(match[1]))
                        if match := re.fullmatch(r'/api/v1/laps/([a-f0-9]{64}:\d+)/samples', path):
                            return self.send(200, api.library.sample(match[1]))
                        if path == '/viewer':
                            return self.send(200, render_app_viewer().encode('utf-8'), 'text/html; charset=utf-8')
                        if path == '/':
                            target = resources() / 'web' / 'app.html'
                        elif path.startswith('/assets/'):
                            root = (resources() / 'web').resolve()
                            target = (root / path[len('/assets/'):]).resolve()
                            shared_asset = target.parent == root and target.suffix in ('.css', '.js', '.svg', '.png', '.ico')
                            bundled_font = target.parent == root / 'fonts' and target.suffix == '.ttf'
                            if not (shared_asset or bundled_font):
                                raise KeyError('Ресурс не найден')
                        else:
                            raise KeyError('Маршрут не найден')
                        if not target.is_file():
                            raise KeyError('Ресурс не найден')
                        return self.send(200, target.read_bytes(), ASSET_TYPES[target.suffix])
                    body = self.body()
                    if method == 'DELETE' and (match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})', path)):
                        api.library.delete_session(match[1])
                        return self.send(200, {'deleted': match[1]})
                    if method == 'PUT' and path == '/api/v1/settings':
                        return self.send(200, api.library.settings(body))
                    if method == 'PUT' and path == '/api/v1/sessions/attributes':
                        if set(body) != {'session_ids', 'attributes'}:
                            raise ValueError('Ожидались session_ids и attributes')
                        return self.send(200, {'sessions': api.library.bulk_attributes(body['session_ids'], body['attributes'])})
                    if method == 'PUT' and (match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})/attributes', path)):
                        api.library.attributes(match[1], body)
                        return self.send(200, {'session': api.library.describe(api.library.row(match[1]))})
                    if method != 'POST':
                        raise KeyError('Маршрут не найден')
                    if match := re.fullmatch(r'/api/v1/catalogs/(karts|tires)', path):
                        return self.send(200, {'entry': api.library.add_catalog_entry(match[1], body)})
                    if path == '/api/v1/diagnostics':
                        return self.send(200, api.diagnostics(body))
                    if path == '/api/v1/demo':
                        # Ready-made session from the build package: copied without analysis (app_core/demo_session.py).
                        from app_core import demo_session
                        session = demo_session.install(api.library, api.library.settings().get('language'))
                        return self.send(200, {'session': session})
                    if path == '/api/v1/imports':
                        return self.error('native_import_required', 'Выберите файлы через меню приложения', 403)
                    if match := re.fullmatch(r'/api/v1/jobs/([a-f0-9]+)/cancel', path):
                        return self.send(200, {'job': api.jobs.cancel(match[1])})
                    if match := re.fullmatch(r'/api/v1/sessions/([a-f0-9]{64})/reanalyze', path):
                        session_id = match[1]
                        api.library.row(session_id)
                        rpm = body.get('rpm')
                        if rpm is not None and not isinstance(rpm, bool):
                            raise ValueError('Настройка RPM должна быть true или false')
                        job = api.jobs.submit('reanalyze', lambda cancel, update: api.service.reanalyze(session_id, rpm, cancel, update))
                        return self.send(202, {'job': job})
                    if path in ('/api/v1/discovery', '/api/v1/devices/list', '/api/v1/downloads'):
                        kind = {'/api/v1/discovery': 'discovery', '/api/v1/devices/list': 'list', '/api/v1/downloads': 'download'}[path]
                        # User input never overrides worker kind, paths, or stage.
                        request = {'full': bool(body.get('full'))} if kind == 'discovery' else {'host': body.get('host'), 'names': body.get('names')}
                        if kind != 'discovery':
                            from app_core.device_service import validate_host
                            request['host'] = validate_host(request['host'])
                            api.jobs.cancel_kind('discovery')
                        job = api.jobs.submit(kind, lambda cancel, update: api.service.device(kind, request, cancel, update))
                        return self.send(202, {'job': job})
                    if path == '/api/v1/export':
                        ids = body.get('session_ids', [])
                        if not isinstance(ids, list) or not ids or len(ids) > 50 or not all(isinstance(item, str) for item in ids):
                            raise ValueError('Выберите от 1 до 50 заездов')
                        from comparison import location_payload, render_payload
                        payloads = [api.library.payload(session_id, common_start=True) for session_id in dict.fromkeys(ids)]
                        payload = location_payload(payloads, payloads[0]['session_id'])
                        settings = api.library.settings()
                        display = {key: settings[key] for key in ('language', 'smoothing', 'driving_zones', 'follow_cursor', 'chart_layout', 'map_split', 'trajectory_colors', 'trajectory_width', 'chart_line_width')}
                        return self.send(200, render_payload(payload, display_settings=display, back_to_index=False).encode('utf-8'), 'text/html; charset=utf-8')
                    raise KeyError('Маршрут не найден')
                except CommunityError as exc:
                    if exc.status >= 500:
                        ERRORS.record('community', '%s %s: %s' % (method, path, exc))
                    self.error(exc.code or 'community_error', str(exc), exc.status, exc.details)
                except (KeyError, FileNotFoundError) as exc:
                    self.error('not_found', str(exc), 404)
                except (ValueError, TypeError, json.JSONDecodeError) as exc:
                    self.error('invalid_request', str(exc))
                except (BrokenPipeError, ConnectionResetError):
                    pass
                except Exception as exc:
                    ERRORS.record('api', '%s %s: %s: %s' % (method, path, type(exc).__name__, exc), exc)
                    self.error('operation_failed', str(exc), 500)

            def diagnostic_file(self, report_id):
                with api.diagnostics_lock:
                    text = api.diagnostic_reports.get(report_id, {}).get('text')
                    name = api.diagnostic_reports.get(report_id, {}).get('filename', '')
                if text is None:
                    raise KeyError('Отчёт не найден; подготовьте его заново')
                body = text.encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'text/plain; charset=utf-8')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('Content-Disposition', 'attachment; filename="' + name + '"')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                self.route('GET')

            def do_POST(self):
                self.route('POST')

            def do_PUT(self):
                self.route('PUT')

            def do_DELETE(self):
                self.route('DELETE')

        self.server = LoopbackServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True

    def diagnostics(self, body):
        """Report preview: the text is kept until the shell saves it (GET by id)."""
        if set(body) - {'include_sessions', 'client', 'shell'}:
            raise ValueError('Неизвестные поля отчёта')
        include = body.get('include_sessions', False)
        if type(include) is not bool:
            raise ValueError('include_sessions: true или false')
        for key in ('client', 'shell'):
            if body.get(key) is not None and not isinstance(body[key], dict):
                raise ValueError('Ожидался JSON object: ' + key)
        from app_core.imagery import app_map_config
        with self.library.lock:
            snapshot = library_snapshot(self.library.db)
        secrets = [self.token, app_map_config().get('arcgis_api_key', ''),
                   getattr(getattr(self.community, 'auth', None), 'access', None)]
        report = build_report(version=self.app_version, snapshot=snapshot, include_sessions=include,
                              client=body.get('client'), shell=body.get('shell'), python_errors=ERRORS.entries(),
                              logs=worker_logs(self.library.paths.logs), secrets=[value for value in secrets if isinstance(value, str)])
        report_id = new_report_id()
        with self.diagnostics_lock:
            self.diagnostic_reports[report_id] = report
            for stale in list(self.diagnostic_reports)[:-4]:
                del self.diagnostic_reports[stale]
        return {'id': report_id, **report}
