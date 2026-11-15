"""Read-only MyChron service; subprocess lifetime is the cancellation boundary."""
from concurrent.futures import ThreadPoolExecutor, as_completed
import ipaddress
from pathlib import Path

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


def execute(request):
    kind = request['kind']
    if kind == 'discovery':
        interface, address, network, candidates = wifi_network()
        priority, rest, sweep = discovery_targets(address, network, candidates, bool(request.get('full')))
        found = []
        for host in priority:
            result = probe_candidate(host, address, .8)
            if result:
                found.append(result)
            if result and result['status'] == 'aim_hello' and not request.get('full'):
                return {'devices': found, 'interface': interface, 'address': address, 'network': str(network)}
        with ThreadPoolExecutor(max_workers=16) as pool:
            for offset in range(0, len(rest), 32):
                for future in as_completed([pool.submit(probe_candidate, host, address, .8) for host in rest[offset:offset + 32]]):
                    result = future.result()
                    if result:
                        found.append(result)
                if any(item['status'] == 'aim_hello' for item in found) and not request.get('full'):
                    break
        return {'devices': found, 'interface': interface, 'address': address, 'network': str(network)}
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
            counts = {'downloaded': 0, 'total': len(names), 'directory': str(downloads)}
            write_json(progress, counts)
            for name in names:
                row = by_name.get(name)
                if row is None:
                    raise ValueError('Заезд отсутствует в свежем списке: ' + name)
                name = safe_name(name)
                if Path(name).suffix.lower() not in ('.xrz', '.hrz', '.xrk'):
                    raise ValueError('Неподдерживаемый формат записи')
                destination = downloads / name
                partial = destination.with_name(name + '.part')
                with partial.open('xb') as stream:
                    meta = client.transfer(command(2, 4, '1:/mem/' + name), stream, expected_size=int(row['size']))
                if not meta['bytes']:
                    raise ValueError('Прибор вернул пустой файл')
                log.json(name + '.json', {'remote_path': '1:/mem/' + name, 'listing': row, 'original': meta,
                         'checks': ['frame_checksum', 'chunk_offsets', 'transfer_size', 'listing_size'], 'telemetry_parsed': False})
                partial.rename(destination)
                paths.append(str(destination))
                counts['downloaded'] = len(paths)
                write_json(progress, counts)
            return {'paths': paths, 'host': host}
    finally:
        log.close()
