"""Diagnostic report for «Report a problem» (stage 4 of the Mac App Store checklist).

The report is a single UTF-8 text file no larger than MAX_REPORT_BYTES. The user saves it
themselves (NSSavePanel in the shell) and sends it themselves; the app sends nothing
over the network. Before saving, the interface shows exactly this text.

Contents: version/build, macOS and architecture, current and recent jobs,
bounded ring buffers of errors from the shell (Swift), Python and JavaScript,
tails of the worker and shell logs. Session metadata (tracks, drivers,
cars, recording file names) is included only at the user's explicit choice; recordings and
GPS are never included. System uptime and free disk space are not
collected (that would require changing the privacy manifest, see docs/PRIVACY_MANIFEST.md).

Everything that ends up in the text goes through Redactor: tokens, keys, passwords, e-mails, account IDs,
query parameters with keys, the home directory (→ ~), the user name and Mac name.
"""
import collections
import datetime
import getpass
import json
import os
from pathlib import Path
import platform
import re
import socket
import sqlite3
import sys
import threading
import time
import traceback
import uuid

MAX_REPORT_BYTES = 256 * 1024
ERROR_LIMIT = 40          # records in each ring buffer
CLIENT_ERROR_LIMIT = 50   # records accepted from JS/the shell
MESSAGE_LIMIT = 2000
SESSION_LIMIT = 200
WORKER_LOGS = 3
WORKER_LOG_TAIL = 8 * 1024
SHELL_LOG_TAIL = 32 * 1024
SHELL_LOG_LINES = 200
SECTION_LIMITS = {'header': 4096, 'operation': 12 * 1024, 'shell': 48 * 1024,
                  'python': 100 * 1024, 'javascript': 32 * 1024, 'sessions': 48 * 1024}
RECORDING_EXTENSIONS = ('xrz', 'hrz', 'xrk', 'drk')
ACTIVE = ('queued', 'running', 'pending', 'cancelling')
# AiM recording header fields that describe a person, a car or a place.
PERSONAL_METADATA = ('Driver', 'Racer', 'Vehicle', 'Session', 'Venue', 'Championship', 'Comment', 'Track')


def iso_time(value=None):
    try:
        moment = datetime.datetime.fromtimestamp(time.time() if value is None else float(value), datetime.timezone.utc)
    except (TypeError, ValueError, OverflowError, OSError):
        return ''
    return moment.strftime('%Y-%m-%dT%H:%M:%SZ')


def clip(value, limit, tail=False):
    text = value if isinstance(value, str) else str(value)
    if len(text) <= limit:
        return text
    return ('…' + text[-(limit - 1):]) if tail else (text[:limit - 1] + '…')


class ErrorLog:
    """Thread-safe ring buffer of the most recent process errors."""

    def __init__(self, limit=ERROR_LIMIT):
        self._entries = collections.deque(maxlen=limit)
        self._lock = threading.Lock()

    def record(self, source, message, exc=None):
        entry = {'time': iso_time(), 'source': clip(str(source), 80), 'message': clip(str(message), MESSAGE_LIMIT)}
        if exc is not None and getattr(exc, '__traceback__', None) is not None:
            lines = traceback.format_exception(type(exc), exc, exc.__traceback__)
            entry['traceback'] = clip(''.join(lines[-12:]), 4000, tail=True)
        with self._lock:
            self._entries.append(entry)

    def entries(self):
        with self._lock:
            return [dict(entry) for entry in self._entries]

    def clear(self):
        with self._lock:
            self._entries.clear()


ERRORS = ErrorLog()


def install_hooks(log=ERRORS):
    """Unhandled exceptions in threads and in the main thread also go into the buffer."""
    previous_thread, previous_main = threading.excepthook, sys.excepthook

    def thread_hook(args):
        if args.exc_type is not SystemExit:
            log.record('thread ' + getattr(args.thread, 'name', '?'), '%s: %s' % (args.exc_type.__name__, args.exc_value), args.exc_value)
        previous_thread(args)

    def main_hook(kind, value, tb):
        if kind is not KeyboardInterrupt:
            log.record('uncaught', '%s: %s' % (kind.__name__, value), value)
        previous_main(kind, value, tb)

    threading.excepthook, sys.excepthook = thread_hook, main_hook


# ---------------------------------------------------------------- redaction

# Names whose values are always secret: `name=value`, `name: value`, and JSON.
STRONG_KEYS = (r'(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|token|'
               r'client[_-]?secret|secret|password|passwd|passphrase|psk|api[_-]?key|apikey|arcgis[_-]?api[_-]?key|'
               r'authorization|cookie|set-cookie|lapscope_session|code[_-]?verifier|private[_-]?key)')
# Generic names — only as a URL query parameter (`?code=…`, `&key=…`).
WEAK_KEYS = r'(?:code|state|key|sig|signature|x-amz-[a-z-]+|auth|credential|nonce)'
# Auth0 account ID: `auth0|65a1…`, `google-oauth2|1122…`, `apple|001234.ab…`.
ACCOUNT_ID = re.compile(r'(?<![\w|.-])[A-Za-z][\w.-]*\|(?=[A-Za-z0-9._-]{10,})[A-Za-z0-9._-]*[A-Za-z0-9]')

# Paths in text. A path segment may contain spaces and Cyrillic, but does not cross
# the start of the next path («… /a.json and /b.xrz»), quotes or a newline.
_SEGMENT = r'''(?:(?!\s[/~$])[^\n\t'"«»<>|*?/])'''
_PATH_START = r'''(?<![^\s=(\[:,])'''  # start of line, a space or a delimiter before the path
_EXT = '|'.join(RECORDING_EXTENSIONS)
# A whole recording path, up to the extension: ~/…, $TMPDIR/…, /Volumes/<volume>/… or any absolute path.
RECORDING_PATH = re.compile(r'(?i)%s(~(?=/)|\$TMPDIR(?=/)|/Volumes/<volume>(?=/)|(?=/))(?:/%s*?)+?\.(%s)\b' % (_PATH_START, _SEGMENT, _EXT))
# Quoted content ending with a recording extension: '…', "…", «…».
QUOTED_RECORDING = re.compile(r'''(?i)'([^'\n]*?)\.(%s)'|"([^"\n]*?)\.(%s)"|«([^»\n]*?)\.(%s)»''' % (_EXT, _EXT, _EXT))
# A recording name without a path or quotes: only the last word before the extension.
BARE_RECORDING = re.compile(r'''(?i)[^\s/\\'"<>:|*?«»()\[\]]+\.(%s)\b''' % _EXT)
# A path under ~: intermediate segments (followed by /) may contain spaces; the last one —
# only if it ends with an extension («Petrov comparison.html»), otherwise up to a space.
HOME_PATH = re.compile(r'''%s~((?:/%s+(?=/))*/(?:%s*?\.[A-Za-z0-9]{1,10}(?![\w-])|[^\s'"«»<>|*?/]*))''' % (_PATH_START, _SEGMENT, _SEGMENT))
QUOTED_HOME_PATH = re.compile(r'''(['"«])~(/[^'"»\n]*)(['"»])''')
# Standard home-directory folders: their names are not personal and are useful for diagnosis.
STANDARD_HOME = ('Library', 'Documents', 'Desktop', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public', 'Applications')
# In ~/Library — application service directories; personal files only in iCloud Drive and cloud folders.
PERSONAL_LIBRARY = ('Mobile Documents', 'CloudStorage')
# Source-code paths (launch tracebacks from a checkout) are kept whole.
CODE_SUFFIXES = ('.py', '.pyc', '.js', '.swift', '.so', '.dylib')
# Common words that occur in session and event names («Race», «Practice») and
# in the report's own service text. They are not replaced as personal values: they do not point
# to a person, and replacing them would corrupt headings, paths (`library.py`) and line labels.
GENERIC_WORDS = frozenset('''
    race practice qualifying qualification quali warmup warm-up training test testing heat final prefinal
    free run session sessions track tracks kart karting rental default unknown none null
    phasta library python shell swift javascript interface webkit macos architecture backend app
    settings jobs job import download reanalyze analysis failed running queued completed cancelled
    error errors recent current operation recording recordings driver vehicle event venue comment
    championship configuration laps local version build schema report support contact
'''.split())


def _collapse_recording(prefix, ext):
    """A whole path or recording name → `~/…/<recording>.xrz`, `/Volumes/<volume>/…/<recording>.xrz`."""
    if prefix.startswith('~/') or prefix == '~':
        root = '~/…/'
    elif prefix.startswith('$TMPDIR/'):
        root = '$TMPDIR/…/'
    elif prefix.startswith('/Volumes/<volume>/'):
        root = '/Volumes/<volume>/…/'
    elif prefix.startswith('/'):
        root = '/…/'
    else:
        root = ''
    return root + '<recording>.' + ext


def _collapse_home(rest):
    """Segments under ~ (rest starts with /): personal folder and file names → «…».

    Standard folders (~/Documents, ~/Desktop, …), the service ~/Library,
    code paths and the part of a path inside an `.app` bundle are kept.
    """
    segments = rest.split('/')[1:]
    if not segments or segments == [''] or segments[0] in ('…', '') or '<' in rest:
        return '~' + rest
    if segments[0] == 'Library' and (len(segments) < 2 or segments[1] not in PERSONAL_LIBRARY):
        return '~' + rest
    if segments[-1].endswith(CODE_SUFFIXES):
        return '~' + rest
    kept, tail = ([segments[0]], segments[1:]) if segments[0] in STANDARD_HOME else ([], segments)
    if segments[0] == 'Library':
        kept, tail = segments[:2], segments[2:]
    if not tail or tail == ['']:
        return '~/' + '/'.join(kept)
    bundle = next((index for index, segment in enumerate(tail) if segment.endswith('.app')), None)
    if bundle is not None:
        result = kept + (['…'] if bundle else []) + tail[bundle:]
    else:
        suffix = re.search(r'\.[A-Za-z0-9]{1,10}$', tail[-1])
        result = kept + ['…'] + (['<file>' + suffix.group(0)] if suffix else [])
    return '~/' + '/'.join(result)


class Redactor:
    """Removes secrets and personal data from arbitrary text.

    personal — session metadata lines (drivers, cars, tracks, file names);
    they are replaced until the user chooses to include session details.
    """

    def __init__(self, home=None, user=None, full_name=None, host=None, secrets=(), personal=(), hide_recordings=True):
        self.homes = sorted({str(value) for value in ([home] if home else _home_candidates()) if value and len(str(value)) > 1},
                            key=len, reverse=True)
        names = [user] if user is not None else _user_names()
        if full_name is None:
            full_name = _full_name()
        if full_name:
            names += [full_name] + [part for part in re.split(r'[\s,]+', full_name) if len(part) >= 3]
        self.names = sorted({name for name in names if isinstance(name, str) and len(name) >= 3}, key=len, reverse=True)
        hosts = [host] if host is not None else _host_names()
        self.hosts = sorted({value for value in hosts if isinstance(value, str) and len(value) >= 3}, key=len, reverse=True)
        self.secrets = sorted({value for value in secrets if isinstance(value, str) and len(value) >= 6}, key=len, reverse=True)
        self.personal = sorted({value.strip() for value in personal if _personal_value(value)}, key=len, reverse=True)
        self.hide_recordings = hide_recordings
        # One regular expression for all lines: the library may hold hundreds of sessions.
        # Boundaries work like word boundaries: «Sochi» does not touch «Sochi2», and a value does not touch <…> placeholders.
        self._personal = re.compile(r'(?<![\w<])(?:%s)(?![\w>])' % '|'.join(map(re.escape, self.personal)), re.I) if self.personal else None

    def __call__(self, value, personal=True):
        """personal=False — for service lines (header, section titles): session metadata
        values are not searched in them; the rest of the redaction is the same."""
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
        for secret in self.secrets:
            text = text.replace(secret, '<redacted>')
        text = re.sub(r'(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+', r'\1 <redacted>', text)
        text = re.sub(r'\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*', '<jwt>', text)
        text = ACCOUNT_ID.sub('<account-id>', text)
        # JSON/Python dicts: "refresh_token": "…", 'password': '…'
        text = re.sub(r'''(?i)(["'])(%s)\1(\s*:\s*)(["'])(?:\\.|(?!\4).)*\4''' % STRONG_KEYS, r'\1\2\1\3\4<redacted>\4', text)
        text = re.sub(r'''(?i)(["'])(%s)\1(\s*:\s*)(?!["'])[^\s,}\]]+''' % STRONG_KEYS, r'\1\2\1\3<redacted>', text)
        # Headers and key=value / key: value pairs
        text = re.sub(r'''(?i)(?<![\w-])(%s)(\s*[=:]\s*)(?!<redacted>|Bearer\b|Basic\b)[^\s&;,'"<>)]+''' % STRONG_KEYS, r'\1\2<redacted>', text)
        text = re.sub(r'''(?i)([?&](?:amp;)?)(%s)=[^&#\s'"<>]*''' % WEAK_KEYS, r'\1\2=<redacted>', text)
        text = re.sub(r'\bAAP[KTE][A-Za-z0-9_.-]{16,}', '<arcgis-key>', text)
        text = re.sub(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '<email>', text)
        if personal and self.personal:
            text = self._personal.sub('<session-data>', text)
        for home in self.homes:
            text = text.replace(home, '~')
        text = re.sub(r'/Users/[^/\s\'"]+', '~', text)
        text = re.sub(r'(?:/private)?/var/folders/[^/\s]+/[^/\s]+/[A-Z]\b', '$TMPDIR', text)
        text = re.sub(r'/Volumes/[^/\n\'"]+(?=/)', '/Volumes/<volume>', text)
        text = re.sub(r'/Volumes/(?!<volume>)[^/\s\'"]+', '/Volumes/<volume>', text)
        if self.hide_recordings:
            # First whole quoted strings and paths (names may contain spaces), then single names.
            text = QUOTED_RECORDING.sub(_quoted_recording, text)
            text = RECORDING_PATH.sub(lambda match: _collapse_recording(match.group(1) + '/', match.group(2)), text)
            text = BARE_RECORDING.sub(r'<recording>.\1', text)
            # Personal folder names under ~ («~/Racing/Petrov Ivan/…») are session details too.
            text = QUOTED_HOME_PATH.sub(lambda match: match.group(1) + _collapse_home(match.group(2)) + match.group(3), text)
            text = HOME_PATH.sub(lambda match: _collapse_home(match.group(1)), text)
        for host in self.hosts:
            text = re.sub(r'(?i)(?<![\w<-])%s(?![\w>-])' % re.escape(host), '<mac-name>', text)
        for name in self.names:
            text = re.sub(r'(?i)(?<![\w<])%s(?![\w>])' % re.escape(name), '<user>', text)
        # Identifiers (sessions, jobs) are shortened; long mixed strings look like keys.
        text = re.sub(r'(?<![A-Za-z0-9])([a-fA-F0-9]{8})[a-fA-F0-9]{24,}(?![A-Za-z0-9])', r'\1…', text)
        text = re.sub(r'(?<![\w-])(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}(?![\w-])', '<redacted>', text)
        return text


def _personal_value(value):
    """Whether a metadata value is suitable for searching the report text.

    At least 4 characters and a letter are required: purely numeric values (kart number «100»,
    year «2026») match percentages, dates, line numbers and bytes, and by
    themselves do not identify a person. Common words (GENERIC_WORDS) are skipped too.
    """
    if not isinstance(value, str):
        return False
    value = value.strip()
    return len(value) >= 4 and re.search(r'[^\W\d_]', value) is not None and value.casefold() not in GENERIC_WORDS


def _quoted_recording(match):
    for index in (1, 3, 5):
        if match.group(index + 1) is not None:
            quote = match.group(0)[0]
            closing = {'«': '»'}.get(quote, quote)
            return quote + _collapse_recording(match.group(index), match.group(index + 1)) + closing
    return match.group(0)


def _home_candidates():
    values = [str(Path.home())]
    try:
        values.append(str(Path.home().resolve()))
    except OSError:
        pass
    return values


def _user_names():
    names = [os.environ.get('USER'), os.environ.get('LOGNAME')]
    try:
        names.append(getpass.getuser())
    except Exception:
        pass
    return names


def _full_name():
    try:
        import pwd
        return pwd.getpwuid(os.getuid()).pw_gecos.split(',')[0].strip()
    except Exception:
        return ''


def _host_names():
    try:
        host = socket.gethostname()  # local call, no network
    except OSError:
        return []
    return [host, host.split('.')[0]]


# ---------------------------------------------------------------- data collection

def library_snapshot(db):
    """Jobs, sessions and settings straight from SQLite (live backend or read-only)."""
    snapshot = {'jobs': [], 'sessions': [], 'settings': {}, 'schema': None, 'tracks': 0, 'catalog_names': [], 'track_names': []}
    snapshot['schema'] = db.execute('PRAGMA user_version').fetchone()[0]
    for (data,) in db.execute('SELECT data FROM jobs ORDER BY rowid DESC LIMIT 100'):
        try:
            snapshot['jobs'].append(json.loads(data))
        except ValueError:
            pass
    attributes = {}
    for session_id, data in db.execute('SELECT session_id, data FROM session_attributes'):
        try:
            attributes[session_id] = json.loads(data)
        except ValueError:
            pass
    for row in db.execute('SELECT id, source_name, status, error, summary, created FROM sessions ORDER BY created DESC'):
        try:
            summary = json.loads(row[4] or '{}')
        except ValueError:
            summary = {}
        summary = summary if isinstance(summary, dict) else {}
        metadata = summary.get('metadata') if isinstance(summary.get('metadata'), dict) else {}
        values = attributes.get(row[0]) if isinstance(attributes.get(row[0]), dict) else {}
        snapshot['sessions'].append({
            'id': row[0], 'source_name': row[1] or '', 'status': row[2], 'error': row[3] or '', 'created': row[5],
            'date': summary.get('date') or '', 'lap_count': summary.get('lap_count'), 'full_lap_count': summary.get('full_lap_count'),
            'track': values.get('track_name') or summary.get('track') or '', 'configuration': values.get('configuration') or '',
            'driver': values.get('driver_name') or metadata.get('Driver') or '',
            'vehicle': values.get('vehicle_name') or metadata.get('Vehicle') or '',
            'event': values.get('event_name') or metadata.get('Session') or '',
            'personal': [metadata.get(key) or '' for key in PERSONAL_METADATA]
                        + [summary.get('track') or ''] + [values.get(key) or '' for key in ('track_name', 'configuration', 'driver_name', 'vehicle_name', 'event_name', 'kart_number')],
        })
    row = db.execute('SELECT data FROM settings WHERE id=1').fetchone()
    if row:
        try:
            snapshot['settings'] = json.loads(row[0])
        except ValueError:
            pass
    for query, key in (('SELECT name FROM local_tracks', 'track_names'), ('SELECT name FROM track_configurations', 'track_names'),
                       ('SELECT name FROM catalogs', 'catalog_names')):
        try:
            snapshot[key] += [name for (name,) in db.execute(query) if isinstance(name, str)]
        except sqlite3.Error:
            pass
    try:
        snapshot['tracks'] = db.execute('SELECT COUNT(*) FROM local_tracks').fetchone()[0]
    except sqlite3.Error:
        pass
    return snapshot


def read_only_snapshot(root):
    """For a report without a running backend: open the library read-only."""
    database = Path(root) / 'library.sqlite'
    if not database.is_file():
        return None
    db = sqlite3.connect('file:%s?mode=ro' % database.as_posix().replace('?', '%3F').replace('#', '%23'), uri=True, timeout=2)
    try:
        return library_snapshot(db)
    finally:
        db.close()


def worker_logs(directory, count=WORKER_LOGS, tail=WORKER_LOG_TAIL):
    """Tails of the latest logs of crashed workers (logs/*.log)."""
    try:
        files = sorted((path for path in Path(directory).glob('*.log') if path.is_file()),
                       key=lambda path: path.stat().st_mtime, reverse=True)[:count]
    except OSError:
        return []
    result = []
    for path in files:
        try:
            with path.open('rb') as stream:
                size = stream.seek(0, 2)
                stream.seek(max(0, size - tail))
                text = stream.read().decode('utf-8', 'replace')
            result.append({'name': path.name, 'time': iso_time(path.stat().st_mtime), 'text': text, 'truncated': size > tail})
        except OSError:
            continue
    return result


def _list(value, limit):
    return [item for item in value[-limit:] if isinstance(item, dict)] if isinstance(value, list) else []


def _field(value, limit=MESSAGE_LIMIT):
    return clip(value, limit) if isinstance(value, str) else ''


def build_report(*, version, snapshot=None, include_sessions=False, client=None, shell=None,
                 python_errors=(), logs=(), secrets=(), redactor=None, now=None, support=None):
    """Build the report. Returns {'text', 'filename', 'bytes', 'sections', 'include_sessions'}.

    snapshot — library_snapshot(); client — interface data (JS errors, screen);
    shell — shell data (Swift errors, controller.log tail, macOS).
    """
    from .paths import ANALYSIS_VERSION
    from .support import support_contact
    include_sessions = include_sessions is True
    client = client if isinstance(client, dict) else {}
    shell = shell if isinstance(shell, dict) else {}
    sessions = (snapshot or {}).get('sessions', [])
    personal = [] if include_sessions else [
        value for session in sessions for value in [session['source_name'], Path(session['source_name']).stem, *session['personal']]
    ] + list((snapshot or {}).get('track_names', [])) + [name for name in (snapshot or {}).get('catalog_names', [])
                                                        if name != 'Стандартная прокатная шина']
    redact = redactor or Redactor(secrets=secrets, personal=personal, hide_recordings=not include_sessions)
    support = support or support_contact()
    moment = time.time() if now is None else now
    sections = []

    # --- environment
    ui = client.get('ui') if isinstance(client.get('ui'), dict) else {}
    shell_os, shell_arch = _field(shell.get('os'), 200), _field(shell.get('arch'), 40)
    contact = ' / '.join(value for value in (support.get('email'), support.get('url')) if value) or 'not configured'
    header = [
        'Phasta diagnostic report',
        'Generated: %s (UTC)' % iso_time(moment),
        'App: Phasta %s (build %s, %s)' % (version.get('version') or 'unknown', version.get('build') or '—', version.get('source') or 'unknown'),
    ]
    if shell.get('version') or shell.get('build'):
        header.append('Shell: %s (%s)' % (_field(shell.get('version'), 40) or '—', _field(shell.get('build'), 40) or '—'))
    header += [
        'macOS: %s%s' % (platform.mac_ver()[0] or 'unknown', ' · shell: ' + shell_os if shell_os else ''),
        'Architecture: %s%s' % (shell_arch or 'unknown', ' · backend: ' + platform.machine()),
        'Python: %s' % platform.python_version(),
        'Library schema: %s · analysis %s' % ((snapshot or {}).get('schema', 'unavailable') if snapshot else 'unavailable', ANALYSIS_VERSION),
        'Interface: language %s · screen %s' % (_field(ui.get('language'), 8) or (snapshot or {}).get('settings', {}).get('language', '—'),
                                               _field(ui.get('screen'), 40) or '—'),
    ]
    if ui.get('user_agent'):
        header.append('WebKit: ' + _field(ui.get('user_agent'), 300))
    header += [
        'Session details: ' + ('included by user choice' if include_sessions else 'not included (default)'),
        'Never included: recordings, GPS tracks, tokens, keys, passwords, uptime, disk space',
        'Redacted: home folder (~), user and Mac names, tokens, keys, passwords, e-mail addresses, account IDs'
        + ('' if include_sessions else ', session details, recording and personal folder names'),
    ]
    sections.append(('header', None, None, header))

    # --- current operation
    jobs = (snapshot or {}).get('jobs', []) if snapshot else []
    active = [job for job in jobs if isinstance(job, dict) and job.get('status') in ACTIVE]
    operation = ['Active jobs: %d' % len(active)] if snapshot else ['Jobs: library unavailable']
    for job in active:
        operation.append('  ' + _job_line(job, include_sessions))
    recent = [job for job in jobs if isinstance(job, dict) and job.get('status') not in ACTIVE][:10]
    if recent:
        operation.append('Recent jobs (newest first):')
        operation += ['  ' + _job_line(job, include_sessions) for job in recent]
    if snapshot:
        counts = collections.Counter(session['status'] for session in sessions)
        operation.append('Library: %d sessions (%s) · %d local tracks' % (
            len(sessions), ', '.join('%s %d' % item for item in sorted(counts.items())) or 'empty', snapshot.get('tracks', 0)))
        settings = snapshot.get('settings', {})
        shown = {key: settings[key] for key in ('language', 'smoothing', 'driving_zones', 'follow_cursor', 'trajectory_width', 'chart_line_width') if key in settings}
        operation.append('Settings: ' + json.dumps(shown, ensure_ascii=False, sort_keys=True))
    sections.append(('operation', 'Current operation', len(active), operation))

    # --- shell
    shell_errors = _list(shell.get('errors'), CLIENT_ERROR_LIMIT)
    lines = ['Recent shell errors: %d' % len(shell_errors)] if shell else ['Shell data unavailable (opened outside Phasta.app)']
    for entry in shell_errors:
        lines.append('  [%s] %s: %s' % (_field(entry.get('time'), 40), _field(entry.get('source'), 80), _field(entry.get('message'))))
    log_tail = shell.get('log_tail') if isinstance(shell.get('log_tail'), str) else ''
    if log_tail:
        tail_lines = log_tail[-SHELL_LOG_TAIL:].splitlines()[-SHELL_LOG_LINES:]
        lines.append('controller.log (backend stderr), last %d lines:' % len(tail_lines))
        lines += ['  ' + line for line in tail_lines]
    sections.append(('shell', 'Shell (Swift)', len(shell_errors), lines))

    # --- Python
    python_errors = list(python_errors)[-ERROR_LIMIT:]
    lines = ['Recent backend errors: %d' % len(python_errors)]
    for entry in python_errors:
        lines.append('  [%s] %s: %s' % (entry.get('time', ''), entry.get('source', ''), entry.get('message', '')))
        if entry.get('traceback'):
            lines += ['    ' + line for line in entry['traceback'].rstrip().splitlines()]
    failed_jobs = [job for job in jobs if isinstance(job, dict) and job.get('status') == 'failed'][:10]
    if failed_jobs:
        lines.append('Failed jobs (newest first): %d' % len(failed_jobs))
        for job in failed_jobs:
            lines.append('  [%s] %s: %s' % (iso_time(job.get('finished') or job.get('created')), _field(job.get('kind'), 40),
                                           _field((job.get('error') or {}).get('message') if isinstance(job.get('error'), dict) else job.get('message'))))
    failed_sessions = [session for session in sessions if session['error']][:10]
    if failed_sessions:
        lines.append('Session analysis errors (newest first): %d' % len(failed_sessions))
        for session in failed_sessions:
            lines.append('  %s %s: %s' % (session['id'], session['status'], _field(session['error'])))
    logs = list(logs)
    for item in logs:
        lines.append('Worker log %s (%s)%s:' % (item['name'], item['time'], ', tail' if item.get('truncated') else ''))
        lines += ['  ' + line for line in item['text'].splitlines()]
    count = len(python_errors) + len(failed_jobs) + len(failed_sessions) + len(logs)
    sections.append(('python', 'Python', count, lines))

    # --- JavaScript
    js_errors = _list(client.get('errors'), CLIENT_ERROR_LIMIT)
    lines = ['Recent interface errors: %d' % len(js_errors)] if client else ['Interface errors unavailable (report prepared without the app window)']
    for entry in js_errors:
        repeat = entry.get('count')
        lines.append('  [%s] %s%s: %s' % (_field(entry.get('time'), 40), _field(entry.get('kind'), 40),
                                         ' ×%d' % repeat if type(repeat) is int and repeat > 1 else '', _field(entry.get('message'))))
        if entry.get('source'):
            lines.append('    at ' + _field(entry.get('source'), 300))
        if entry.get('stack'):
            lines += ['    ' + line for line in _field(entry.get('stack'), 3000).splitlines()[:15]]
    sections.append(('javascript', 'JavaScript', len(js_errors), lines))

    # --- sessions: only at the user's explicit choice
    if include_sessions:
        lines = ['Sessions (newest first, at most %d of %d):' % (min(len(sessions), SESSION_LIMIT), len(sessions))]
        for session in sessions[:SESSION_LIMIT]:
            lines.append('  ' + ' · '.join(str(value) for value in (
                session['id'], session['source_name'], session['date'] or '—', session['track'] or '—', session['configuration'] or '—',
                'driver ' + (session['driver'] or '—'), 'vehicle ' + (session['vehicle'] or '—'), 'event ' + (session['event'] or '—'),
                'laps %s/%s' % (session['lap_count'] if session['lap_count'] is not None else '—',
                                session['full_lap_count'] if session['full_lap_count'] is not None else '—'),
                session['status'])))
        sections.append(('sessions', 'Sessions (included by user choice)', len(sessions), lines))

    # --- assembling the text with limits
    # The header and section titles are service text: session metadata is not searched in them
    # (otherwise a session named «Race» or «Python» would corrupt a title). The support contact is
    # a public verified value (support_contact); it is added after redaction
    # so that the support e-mail does not turn into <email>.
    plain = (lambda text: redact(text, personal=False)) if isinstance(redact, Redactor) else redact
    parts, meta = [], []
    for key, title, count, lines in sections:
        if key == 'header':
            body = plain('\n'.join(lines)) + '\nSupport contact: ' + contact
        else:
            body = '\n'.join(([plain('== %s ==' % title)] if title else []) + [redact('\n'.join(lines))])
        body = _limit(body, SECTION_LIMITS[key], keep_tail=key in ('shell', 'python', 'javascript'))
        parts.append(body)
        meta.append({'id': key, 'count': count})
    if not include_sessions:
        meta.append({'id': 'sessions', 'count': None})
    text = '\n\n'.join(parts) + '\n'
    text = _limit(text, MAX_REPORT_BYTES)
    stamp = datetime.datetime.fromtimestamp(moment, datetime.timezone.utc).strftime('%Y%m%d-%H%M%S')
    return {'text': text, 'filename': 'Phasta-diagnostics-%s.txt' % stamp, 'bytes': len(text.encode('utf-8')),
            'sections': meta, 'include_sessions': include_sessions, 'support': support}


def _job_line(job, include_sessions):
    progress = job.get('progress')
    parts = [_field(job.get('kind'), 40) or '?', _field(job.get('status'), 20) or '?']
    if isinstance(progress, (int, float)):
        parts.append('%d%%' % round(100 * max(0, min(1, progress))))
    if isinstance(job.get('bytes_total'), (int, float)) and job.get('bytes_total'):
        parts.append('%s/%s bytes' % (job.get('bytes_done', 0), job.get('bytes_total')))
    if include_sessions and job.get('current'):
        parts.append('current ' + _field(job.get('current'), 200))
    parts.append(_field(job.get('message'), 300))
    parts.append('started ' + iso_time(job.get('created')))
    if job.get('finished'):
        parts.append('finished ' + iso_time(job.get('finished')))
    return ' · '.join(part for part in parts if part)


def _limit(text, limit, keep_tail=False):
    data = text.encode('utf-8')
    if len(data) <= limit:
        return text
    marker = '\n[… truncated to %d KB …]\n' % (limit // 1024)
    room = limit - len(marker.encode('utf-8'))
    if keep_tail:
        # The section title is kept, its beginning is truncated: the latest errors matter more.
        head, _, rest = text.partition('\n')
        rest_data = rest.encode('utf-8')
        room -= len(head.encode('utf-8')) + 1
        return head + marker + rest_data[-room:].decode('utf-8', 'ignore')
    return data[:room].decode('utf-8', 'ignore') + marker


def new_report_id():
    return uuid.uuid4().hex


def standalone_report(data_dir, shell, cache_dir=None):
    """Shell report when the local service is not running: no DB record and no network."""
    from .app_version import app_version
    snapshot, logs, errors = None, [], []
    if data_dir:
        try:
            snapshot = read_only_snapshot(data_dir)
        except (sqlite3.Error, OSError) as exc:
            errors.append({'time': iso_time(), 'source': 'library', 'message': 'Library is unreadable: %s' % exc})
        logs = worker_logs(Path(data_dir) / 'logs')
    from .imagery import app_map_config
    # The same ArcGIS key as in the main path (app_backend/api.py): it could have ended up in the logs.
    secrets = [app_map_config().get('arcgis_api_key', '')]
    return build_report(version=app_version(), snapshot=snapshot, shell=shell, python_errors=errors, logs=logs,
                        secrets=[value for value in secrets if isinstance(value, str) and value])
