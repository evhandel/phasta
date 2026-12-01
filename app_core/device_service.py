"""Read-only MyChron service; subprocess lifetime is the cancellation boundary."""
from concurrent.futures import ThreadPoolExecutor, as_completed
import errno
import ipaddress
from pathlib import Path
import threading
import time

from mychron import (Client, MyChronTransientError, RunLog, command, discovery_targets, probe_candidate,
                     safe_name, wifi_network)
from .library import write_json


def network_info():
    interface, address, network, _ = wifi_network()
    return {'interface': interface, 'address': address, 'network': str(network)}


def validate_host(value):
    address = ipaddress.IPv4Address(value)
    if address.is_loopback or address.is_unspecified or address.is_multicast or not (address.is_private or address.is_link_local):
        raise ValueError('Укажите локальный IPv4-адрес MyChron')
    return str(address)


# connect() errors macOS returns when "Local Network" is not allowed
# or the prompt is still on screen: the operation is rejected at once, with no SYN on the network (TN3179).
# A missing host on the same subnet gives a timeout/ECONNREFUSED/EHOSTDOWN.
LOCAL_NETWORK_POLICY_ERRNOS = frozenset({errno.EHOSTUNREACH, errno.EPERM, errno.EACCES})
# After how many consecutive "denied" attempts with no other response at all
# to stop scanning the subnet: when denied, it would find nothing anyway.
LOCAL_NETWORK_EARLY_STOP = 8


def local_network_denied(found, errors):
    """True if nothing was found and all attempts were rejected as a \"Local Network\" denial."""
    return not found and bool(errors) and all(code in LOCAL_NETWORK_POLICY_ERRNOS for code in errors)


# Set by the worker's SIGTERM handler (app_backend/worker.py) when the job is cancelled: the
# current request/reply exchange finishes, then the connection is closed in order, so the next
# job does not meet a device still answering a connection that vanished mid-reply.
STOP = threading.Event()


class Stopped(Exception):
    pass


def check_stop():
    if STOP.is_set():
        raise Stopped('Задание отменено')


# Silent retries of list/download after a transient device error, with these pauses (seconds).
# 01.12.2026, MyChron 6: right after a previous connection the first exchange sometimes got
# ConnectionResetError a second into the transfer, or a reply to another request
# ("Первый заголовок не подтверждает запрошенную команду"); a new connection worked.
RETRY_DELAYS = (1.0, 2.0)
TRANSIENT_ERRORS = (ConnectionResetError, BrokenPipeError, ConnectionAbortedError, MyChronTransientError)


def transient_error(exc):
    """Errors worth a fresh connection. Never a "Local Network" denial, a timeout, a refused
    connection or a logical error (names, sizes, checksums, unsupported formats)."""
    if getattr(exc, 'errno', None) in LOCAL_NETWORK_POLICY_ERRNOS:
        return False
    return isinstance(exc, TRANSIENT_ERRORS)


def discover(request):
    interface, address, network, candidates = wifi_network()
    priority, rest, sweep = discovery_targets(address, network, candidates, bool(request.get('full')))
    found, errors = [], []

    def result():
        value = {'devices': found, 'interface': interface, 'address': address, 'network': str(network)}
        if local_network_denied(found, errors):
            # A separate status instead of "not found": the app is waiting for the macOS permission.
            value['local_network_denied'] = True
        return value

    def probe(host):
        # After a stop request no new connection is opened; probes already running finish their HELLO.
        return None if STOP.is_set() else probe_candidate(host, address, .8, errors)

    for host in priority:
        check_stop()
        item = probe(host)
        if item:
            found.append(item)
        if item and item['status'] == 'aim_hello' and not request.get('full'):
            return result()
    with ThreadPoolExecutor(max_workers=16) as pool:
        for offset in range(0, len(rest), 32):
            check_stop()
            if len(errors) >= LOCAL_NETWORK_EARLY_STOP and local_network_denied(found, errors):
                break
            for future in as_completed([pool.submit(probe, host) for host in rest[offset:offset + 32]]):
                item = future.result()
                if item:
                    found.append(item)
            if any(item['status'] == 'aim_hello' for item in found) and not request.get('full'):
                break
    check_stop()
    return result()


class _Download:
    """Download state that survives a reconnect: verified recordings stay, the interrupted one restarts."""

    def __init__(self, request, log):
        names = request.get('names')
        if not isinstance(names, list) or not names or len(names) > 1000 or not all(isinstance(n, str) for n in names):
            raise ValueError('Выберите записи для скачивания')
        self.names = list(dict.fromkeys(names))
        self.downloads = log.path / 'downloads'
        self.downloads.mkdir(exist_ok=True)
        self.progress = Path(request['stage']) / 'download-progress.json'
        self.log = log
        self.paths = []
        self.counts = None
        self.finished_bytes = 0
        self.last_write = 0.0

    def retrying(self, retries):
        """The connection broke: show the retry in the job and drop the unverified bytes."""
        if self.counts is not None:
            self.counts.update(device_retries=list(retries), current_bytes=0, bytes_done=self.finished_bytes)
            write_json(self.progress, self.counts)

    def on_bytes(self, received, size):
        counts = self.counts
        counts.update(current_bytes=received, current_size=size, bytes_done=self.finished_bytes + received)
        now = time.monotonic()
        # At most ~4 times per second: each snapshot writes a file and a job row.
        if received in (0, size) or now - self.last_write >= .25:
            write_json(self.progress, counts)
            self.last_write = now

    def run(self, client, rows):
        by_name = {row['name']: row for row in rows}
        if self.counts is None:
            # downloaded: only fully verified recordings (analysis starts from them);
            # current/current_bytes/current_size: live progress of the current recording,
            # bytes_done/bytes_total: from sizes in the fresh device list.
            self.counts = {'downloaded': 0, 'total': len(self.names), 'directory': str(self.downloads), 'current': None,
                           'current_bytes': 0, 'current_size': 0, 'bytes_done': 0,
                           'bytes_total': sum(int(by_name[n]['size']) for n in self.names if n in by_name)}
            write_json(self.progress, self.counts)
        counts = self.counts
        for name in self.names[len(self.paths):]:
            row = by_name.get(name)
            if row is None:
                raise ValueError('Заезд отсутствует в свежем списке: ' + name)
            name = safe_name(name)
            if Path(name).suffix.lower() not in ('.xrz', '.hrz', '.xrk'):
                raise ValueError('Неподдерживаемый формат записи')
            destination = self.downloads / name
            partial = destination.with_name(name + '.part')
            # Left by a broken attempt of this same job; never a verified recording.
            partial.unlink(missing_ok=True)
            counts.update(current=name, current_bytes=0, current_size=int(row['size']))
            with partial.open('xb') as stream:
                meta = client.transfer(command(2, 4, '1:/mem/' + name), stream, expected_size=int(row['size']),
                                       on_bytes=self.on_bytes)
            if not meta['bytes']:
                raise ValueError('Прибор вернул пустой файл')
            self.log.json(name + '.json', {'remote_path': '1:/mem/' + name, 'listing': row, 'original': meta,
                          'checks': ['frame_checksum', 'chunk_offsets', 'transfer_size', 'listing_size'], 'telemetry_parsed': False})
            partial.rename(destination)
            self.paths.append(str(destination))
            self.finished_bytes += meta['bytes']
            counts.update(downloaded=len(self.paths), bytes_done=self.finished_bytes)
            write_json(self.progress, counts)
        return {'paths': self.paths}


def execute(request):
    kind = request['kind']
    if kind == 'discovery':
        return discover(request)
    host = validate_host(request['host'])
    log = RunLog(Path(request['stage']) / 'device')
    try:
        download = _Download(request, log) if kind == 'download' else None
        retries = []
        for attempt in range(len(RETRY_DELAYS) + 1):
            check_stop()
            try:
                with Client(host, log, timeout=10, checkpoint=check_stop) as client:
                    rows = client.sessions()  # Fresh listing and HELLO on each connection.
                    result = download.run(client, rows) if download else {'sessions': rows}
                break
            except Exception as exc:
                if attempt == len(RETRY_DELAYS) or not transient_error(exc):
                    raise
                # The connection is already closed (Client.__exit__); the device gets a pause first.
                retries.append(type(exc).__name__ + ': ' + str(exc))
                log.event('retry', attempt=attempt + 1, error=retries[-1], delay=RETRY_DELAYS[attempt])
                if download:
                    download.retrying(retries)
                if STOP.wait(RETRY_DELAYS[attempt]):
                    check_stop()
        result['host'] = host
        if retries:
            result['device_retries'] = retries
        return result
    finally:
        log.close()
