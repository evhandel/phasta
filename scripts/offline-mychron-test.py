#!/usr/bin/env python3
"""Offline operator harness. Device traffic only originates in the sandbox app.

Prepare once with --prepare /absolute/Phasta.app. Thereafter open the adjacent
MyChron-Offline-Test.command. No pip, network setup, or internet is needed.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import signal
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / 'reports' / 'offline-mychron-test'
CONFIG = EVIDENCE / 'prepared.json'
BUNDLE_ID = 'org.local.lapscope.sandbox-audit'
CONTAINER = Path.home() / 'Library' / 'Containers' / BUNDLE_ID / 'Data' / 'offline-mychron-tests'
SCRIPT = ROOT / 'scripts' / 'ui-smoke-mychron-offline.js'


def write_json(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    temporary.replace(path)


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify_bundle(app):
    with (app / 'Contents' / 'Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    if info.get('CFBundleIdentifier') != BUNDLE_ID:
        raise ValueError('Нужна отдельная сборка --sandbox-audit; обычная сборка не подходит')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(app)], check=True, capture_output=True)
    entitlements = {}
    binaries = {}
    for name in ('Phasta', 'phasta-backend'):
        binary = app / 'Contents' / 'MacOS' / name
        raw = subprocess.run(['/usr/bin/codesign', '-d', '--entitlements', ':-', str(binary)],
                             check=True, capture_output=True).stdout
        rights = plistlib.loads(raw)
        if rights.get('com.apple.security.app-sandbox') is not True:
            raise ValueError('Sandbox выключен: ' + name)
        if name == 'phasta-backend' and rights != {
                'com.apple.security.app-sandbox': True, 'com.apple.security.inherit': True}:
            raise ValueError('Неверные права наследующего backend')
        if name == 'Phasta' and any(rights.get('com.apple.security.' + right) is not True
                                   for right in ('network.client', 'network.server')):
            raise ValueError('Отсутствуют сетевые права оболочки')
        entitlements[name] = rights
        binaries[name] = sha256(binary)
    return {'app': str(app), 'bundle_id': BUNDLE_ID, 'binaries': binaries, 'entitlements': entitlements}


def local_host(value):
    address = ipaddress.IPv4Address(value.strip())
    if address.is_loopback or address.is_unspecified or address.is_multicast or not (address.is_private or address.is_link_local):
        raise ValueError('Нужен локальный IPv4-адрес MyChron')
    return str(address)


def stop(process):
    # Only this launcher-created session is signalled, never another Phasta.
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait()


class Run:
    def __init__(self, prepared, simulation):
        self.app = Path(prepared['app'])
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
        self.path = CONTAINER / stamp
        self.path.mkdir(parents=True, mode=0o700)
        self.report = {'status': 'running', 'simulation': simulation,
                       'started': datetime.now(timezone.utc).isoformat(), 'bundle': prepared,
                       'directory': str(self.path), 'steps': [], 'limitations': [
                           'Wi-Fi joined manually; native scan/join not tested',
                           'UDP reply reception not independently verified',
                           'External file import and old-library migration not tested']}
        self.save()
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        link = EVIDENCE / ('latest-simulation' if simulation else 'latest')
        if link.is_symlink():
            link.unlink()
        if not link.exists():
            link.symlink_to(self.path, target_is_directory=True)
        print('\nРезультаты сохраняются здесь:\n' + str(self.path), flush=True)

    def save(self):
        write_json(self.path / 'report.json', self.report)

    def step(self, operation, *, host=None, recording=None, timeout=90):
        number = len(self.report['steps']) + 1
        prefix = self.path / f'{number:02d}-{operation}'
        settings = {'operation': operation, 'host': host, 'recording': recording,
                    'timeoutSeconds': timeout, 'simulation': self.report['simulation']}
        script = prefix.with_suffix('.js')
        script.write_text('const OFFLINE_TEST_CONFIG = ' + json.dumps(settings) + ';\n' + SCRIPT.read_text())
        entry = {'operation': operation, 'settings': settings, 'status': 'running'}
        self.report['steps'].append(entry)
        self.save()
        labels = {'startup': 'Запуск приложения', 'discovery': 'Поиск MyChron (до 90 секунд)',
                  'list': 'Чтение списка записей', 'download': 'Скачивание и анализ (до 10 минут)'}
        print('\n' + labels[operation] + '…', flush=True)
        environment = os.environ.copy()
        environment['LAPSCOPE_DATA_DIR'] = str(self.path / 'library')
        with prefix.with_suffix('.launch.log').open('wb') as log:
            process = subprocess.Popen([str(self.app / 'Contents/MacOS/Phasta'),
                                        '--ui-smoke-script', str(script), '--ui-smoke-output', str(prefix)],
                                       env=environment, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            started = time.monotonic()
            try:
                while process.poll() is None:
                    if time.monotonic() - started > timeout + 90:
                        raise TimeoutError('Приложение не завершило этап вовремя')
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        print('  Проверка выполняется; если macOS запрашивает доступ к локальной сети, разрешите его.', flush=True)
                entry['exit_code'] = process.returncode
                wrapper = json.loads(prefix.read_text())
                entry['wrapper'] = wrapper
                if process.returncode or not wrapper.get('ok'):
                    raise RuntimeError('Ошибка оболочки: ' + str(wrapper.get('error') or process.returncode))
                checks = json.loads(prefix.with_suffix('.checks.json').read_text())
                entry['checks'] = checks
                if not prefix.with_suffix('.png').is_file() or not prefix.with_suffix('.page.json').is_file():
                    raise RuntimeError('Не сохранён снимок окна или его описание')
                entry['status'] = 'passed' if checks.get('ok') else 'failed'
                if not checks.get('ok'):
                    entry['error'] = checks.get('error', 'Этап не завершён')
                self.save()
                return checks
            except BaseException as error:
                stop(process)
                entry.update(status='interrupted' if isinstance(error, KeyboardInterrupt) else 'failed', error=str(error))
                self.save()
                raise

    def finish(self, status, error=None):
        self.report.update(status=status, finished=datetime.now(timezone.utc).isoformat())
        if error:
            self.report['error'] = str(error)
        self.save()
        text = {'passed': 'Список прочитан, выбранная запись скачана и обработана.',
                'startup_passed': 'Локальный запуск проверен; прибор не опрашивался.',
                'incomplete': 'Тест остановлен до скачивания записи.',
                'failed': 'Тест завершился с ошибкой. Это результат для разбора, сохраните отчёт.',
                'interrupted': 'Тест прерван; доступные результаты сохранены.'}[status]
        (self.path / 'РЕЗУЛЬТАТ.txt').write_text(text + '\n\n' + str(self.path / 'report.json') + '\n')
        print('\n' + text + '\nОтчёт: ' + str(self.path / 'report.json'), flush=True)
        if not self.report['simulation']:
            print('Теперь можно вернуть обычный Wi-Fi и написать в чат: «Локальный тест завершён».', flush=True)


def require(checks):
    if not checks.get('ok'):
        raise RuntimeError(checks.get('error', 'Этап не пройден'))
    return checks


def input_host(prompt):
    while True:
        value = input(prompt).strip()
        if not value:
            return None
        try:
            return local_host(value)
        except ValueError as error:
            print(error)


def choose(rows, label):
    while True:
        value = input(label + ' (Enter — закончить тест): ').strip()
        if not value:
            return None
        if value.isdecimal() and 1 <= int(value) <= len(rows):
            return rows[int(value) - 1]
        print('Введите номер из списка.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prepare', type=Path)
    parser.add_argument('--check-only', action='store_true', help='Startup only; no device traffic')
    parser.add_argument('--simulation', action='store_true', help='Label a local simulator run, requires --host and --recording')
    parser.add_argument('--host', type=local_host)
    parser.add_argument('--recording')
    args = parser.parse_args()
    if args.prepare:
        prepared = verify_bundle(args.prepare.resolve())
        prepared['prepared_at'] = datetime.now(timezone.utc).isoformat()
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        write_json(CONFIG, prepared)
        print('Готова отдельная тестовая сборка: ' + prepared['app'])
        return 0
    if args.simulation and (not args.host or not args.recording):
        parser.error('--simulation requires --host and --recording (never auto-discover on a normal LAN)')
    prepared = json.loads(CONFIG.read_text())
    current = verify_bundle(Path(prepared['app']))
    if current['binaries'] != prepared['binaries']:
        raise ValueError('Подготовленная сборка изменилась. Требуется повторная подготовка.')
    print('ЛОКАЛЬНЫЙ ТЕСТ MYCHRON' + (' — СИМУЛЯТОР' if args.simulation else ''))
    print('Отдельная пустая библиотека; прибор используется только для чтения.\nCtrl+C — остановить тест.')
    if not args.simulation and not args.check_only:
        print('\nВключите MyChron, подключите Mac к его Wi-Fi через меню macOS.\n'
              'Подождите 20 секунд. Интернет для теста не нужен.\n'
              'Закройте другие программы, которые подключаются к прибору.')
        if input('Mac уже подключён к Wi-Fi MyChron? Введите да: ').strip().lower() != 'да':
            print('Сетевой тест не запускался. Запустите файл ещё раз после подключения.')
            return 0
    run = Run(prepared, args.simulation)
    try:
        if args.check_only:
            require(run.step('startup', timeout=30))
            run.finish('startup_passed')
            return 0
        run.report['model_note'] = 'local simulator' if args.simulation else input('Модель прибора (6 / 5S / другая; можно Enter): ').strip()
        run.save()
        host = args.host
        if not args.simulation and not host:
            host = input_host('IP прибора, если известен (Enter — автоматический поиск): ')
        if not host:
            discovery = run.step('discovery')
            network = discovery.get('network')
            if network:
                print('Сеть Mac: ' + json.dumps(network, ensure_ascii=False))
            devices = [d for d in (discovery.get('result') or {}).get('devices', []) if d.get('status') == 'aim_hello']
            if len(devices) == 1:
                host = devices[0]['host']
                print('Найден MyChron: ' + host)
            elif devices:
                for i, device in enumerate(devices, 1):
                    print(f'{i}. {device["host"]}')
                chosen = choose(devices, 'Номер прибора')
                host = chosen['host'] if chosen else None
            if not host:
                print('Автоматический поиск не выбрал прибор. ' + discovery.get('error', ''))
                print('Используйте адрес именно прибора, не адрес Mac. Если он неизвестен, просто завершите тест.')
                host = input_host('IP MyChron вручную (Enter — закончить): ')
            if not host:
                run.finish('incomplete')
                return 2
        run.report['host'] = host
        run.save()
        listing = require(run.step('list', host=host))
        rows = [row for row in listing['result']['sessions']
                if Path(row['name']).suffix.lower() in ('.xrz', '.hrz', '.xrk')]
        if not rows:
            run.finish('incomplete', 'На приборе нет поддерживаемых записей')
            return 2
        for i, row in enumerate(rows, 1):
            print(f'{i:3}. {row["name"]} | {int(row["size"]) / 1048576:.1f} МБ | '
                  f'{row.get("date", "")} {row.get("hour", "")} | {row.get("track_name", "")}')
        print('\nДля первой проверки выберите небольшую запись с кругами.')
        if args.recording:
            selected = next((r for r in rows if r['name'] == args.recording), None)
            if selected is None:
                raise ValueError('Указанной записи нет в свежем списке')
        else:
            selected = choose(rows, 'Номер одной записи для скачивания')
        if selected is None:
            run.finish('incomplete')
            return 2
        run.report['selected'] = selected
        run.save()
        downloaded = require(run.step('download', host=host, recording=selected['name'], timeout=600))
        originals = []
        for path in (run.path / 'library' / 'originals').glob('*/*'):
            if path.is_file():
                originals.append({'path': str(path.relative_to(run.path)), 'bytes': path.stat().st_size, 'sha256': sha256(path)})
        run.report['originals'] = originals
        ready_ids = {s['id'] for s in downloaded['result']['sessions'] if s['status'] == 'ready'}
        if not originals or not any(item['sha256'] in ready_ids and item['bytes'] == int(selected['size']) for item in originals):
            raise ValueError('Не подтверждены размер и SHA-256 сохранённого оригинала')
        run.finish('passed')
        return 0
    except KeyboardInterrupt:
        run.finish('interrupted')
        return 130
    except Exception as error:
        run.finish('failed', error)
        print(str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (Exception, KeyboardInterrupt) as error:
        print('Не удалось запустить тест: ' + str(error) + '\nВернитесь в чат для проверки подготовки.', file=sys.stderr)
        sys.exit(1)
