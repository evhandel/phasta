"""Read-only MyChron service; subprocess lifetime is the cancellation boundary."""
from concurrent.futures import ThreadPoolExecutor, as_completed
import errno
import ipaddress
from pathlib import Path
import time

from mychron import Client, RunLog, command, discovery_targets, probe_candidate, safe_name, wifi_network
from .library import write_json


def network_info():
    interface, address, network, _ = wifi_network()
    return {'interface': interface, 'address': address, 'network': str(network)}


def validate_host(value):
    address = ipaddress.IPv4Address(value)
    if address.is_loopback or address.is_unspecified or address.is_multicast or not (address.is_private or address.is_link_local):
        raise ValueError('Укажите локальный IPv4-адрес MyChron')
    return str(address)


# Ошибки connect(), которыми macOS отвечает, когда «Локальная сеть» не разрешена
# или запрос ещё на экране: операция отклоняется сразу, без SYN в сеть (TN3179).
# Отсутствующий хост в той же подсети даёт таймаут/ECONNREFUSED/EHOSTDOWN.
LOCAL_NETWORK_POLICY_ERRNOS = frozenset({errno.EHOSTUNREACH, errno.EPERM, errno.EACCES})
# После скольких подряд «запрещённых» попыток без единого другого ответа
# не продолжать перебор подсети: при запрете он всё равно ничего не найдёт.
LOCAL_NETWORK_EARLY_STOP = 8


def local_network_denied(found, errors):
    """True, если ничего не найдено и все попытки отклонены как запрет «Локальной сети»."""
    return not found and bool(errors) and all(code in LOCAL_NETWORK_POLICY_ERRNOS for code in errors)


def discover(request):
    interface, address, network, candidates = wifi_network()
    priority, rest, sweep = discovery_targets(address, network, candidates, bool(request.get('full')))
    found, errors = [], []

    def result():
        value = {'devices': found, 'interface': interface, 'address': address, 'network': str(network)}
        if local_network_denied(found, errors):
            # Отдельный статус вместо «не найдено»: приложение ждёт разрешения macOS.
            value['local_network_denied'] = True
        return value

    for host in priority:
        item = probe_candidate(host, address, .8, errors)
        if item:
            found.append(item)
        if item and item['status'] == 'aim_hello' and not request.get('full'):
            return result()
    with ThreadPoolExecutor(max_workers=16) as pool:
        for offset in range(0, len(rest), 32):
            if len(errors) >= LOCAL_NETWORK_EARLY_STOP and local_network_denied(found, errors):
                break
            for future in as_completed([pool.submit(probe_candidate, host, address, .8, errors) for host in rest[offset:offset + 32]]):
                item = future.result()
                if item:
                    found.append(item)
            if any(item['status'] == 'aim_hello' for item in found) and not request.get('full'):
                break
    return result()


def execute(request):
    kind = request['kind']
    if kind == 'discovery':
        return discover(request)
    host = validate_host(request['host'])
    log = RunLog(Path(request['stage']) / 'device')
    try:
        with Client(host, log, timeout=10) as client:
            rows = client.sessions()  # Fresh listing and HELLO on each connection.
            if kind == 'list':
                return {'sessions': rows, 'host': host}
            names = request.get('names')
            if not isinstance(names, list) or not names or len(names) > 1000 or not all(isinstance(n, str) for n in names):
                raise ValueError('Выберите записи для скачивания')
            by_name = {row['name']: row for row in rows}
            downloads = log.path / 'downloads'
            downloads.mkdir()
            paths = []
            names = list(dict.fromkeys(names))
            progress = Path(request['stage']) / 'download-progress.json'
            # downloaded — только целиком проверенные записи (по ним стартует анализ);
            # current/current_bytes/current_size — живой ход текущей записи,
            # bytes_done/bytes_total — по размерам из свежего списка прибора.
            counts = {'downloaded': 0, 'total': len(names), 'directory': str(downloads), 'current': None,
                      'current_bytes': 0, 'current_size': 0, 'bytes_done': 0,
                      'bytes_total': sum(int(by_name[n]['size']) for n in names if n in by_name)}
            write_json(progress, counts)
            finished_bytes = 0
            last_write = 0.0

            def on_bytes(received, size):
                nonlocal last_write
                counts.update(current_bytes=received, current_size=size, bytes_done=finished_bytes + received)
                now = time.monotonic()
                # Не чаще ~4 раз в секунду: каждый снимок — запись файла и строки задания.
                if received in (0, size) or now - last_write >= .25:
                    write_json(progress, counts)
                    last_write = now

            for name in names:
                row = by_name.get(name)
                if row is None:
                    raise ValueError('Заезд отсутствует в свежем списке: ' + name)
                name = safe_name(name)
                if Path(name).suffix.lower() not in ('.xrz', '.hrz', '.xrk'):
                    raise ValueError('Неподдерживаемый формат записи')
                destination = downloads / name
                partial = destination.with_name(name + '.part')
                counts.update(current=name, current_bytes=0, current_size=int(row['size']))
                with partial.open('xb') as stream:
                    meta = client.transfer(command(2, 4, '1:/mem/' + name), stream, expected_size=int(row['size']),
                                           on_bytes=on_bytes)
                if not meta['bytes']:
                    raise ValueError('Прибор вернул пустой файл')
                log.json(name + '.json', {'remote_path': '1:/mem/' + name, 'listing': row, 'original': meta,
                         'checks': ['frame_checksum', 'chunk_offsets', 'transfer_size', 'listing_size'], 'telemetry_parsed': False})
                partial.rename(destination)
                paths.append(str(destination))
                finished_bytes += meta['bytes']
                counts.update(downloaded=len(paths), bytes_done=finished_bytes)
                write_json(progress, counts)
            return {'paths': paths, 'host': host}
    finally:
        log.close()
