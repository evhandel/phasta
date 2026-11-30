"""Локальный анализ без сети: импорт, разбор в worker, круги и сектора не выходят за loopback.

Чек-лист MAS, этап 4. Сетевые обращения запрещаются подменой модуля socket в процессе
теста и в настоящем worker-процессе (тот же путь, что у приложения: AnalysisService.worker).
Обращения из нативного кода в обход socket этим тестом не ловятся; WebView проверяет
scripts/ui-smoke-offline.js. Используется только копия записи из runs/.
"""
import ipaddress
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SAMPLE = ROOT / 'runs/20261027T172300.815993Z/downloads/a_0251.xrz'
LOG_ENV = 'PHASTA_OFFLINE_TEST_LOG'


def _loopback(address):
    if not isinstance(address, tuple):
        return True  # AF_UNIX и прочие локальные адреса.
    host = address[0]
    if host in ('localhost', ''):
        return True
    try:
        return ipaddress.ip_address(host.split('%')[0]).is_loopback
    except ValueError:
        return False  # Имя хоста потребовало бы DNS.


def network_guards(record):
    """Патчи, которые отказывают в любом не-loopback подключении и DNS, записывая попытку."""
    connect, connect_ex, sendto = socket.socket.connect, socket.socket.connect_ex, socket.socket.sendto
    getaddrinfo, gethostbyname = socket.getaddrinfo, socket.gethostbyname

    def refuse(kind, target):
        record(kind + ' ' + str(target))
        raise OSError(101, 'Network is unreachable (offline test)')

    def guarded_connect(self, address):
        return connect(self, address) if _loopback(address) else refuse('connect', address)

    def guarded_connect_ex(self, address):
        return connect_ex(self, address) if _loopback(address) else refuse('connect_ex', address)

    def guarded_sendto(self, data, *args):
        address = args[-1]
        return sendto(self, data, *args) if _loopback(address) else refuse('sendto', address)

    def guarded_getaddrinfo(host, *args, **kwargs):
        return getaddrinfo(host, *args, **kwargs) if _loopback((host,)) else refuse('getaddrinfo', host)

    def guarded_gethostbyname(host):
        return gethostbyname(host) if _loopback((host,)) else refuse('gethostbyname', host)

    return [patch.object(socket.socket, 'connect', guarded_connect),
            patch.object(socket.socket, 'connect_ex', guarded_connect_ex),
            patch.object(socket.socket, 'sendto', guarded_sendto),
            patch.object(socket, 'getaddrinfo', guarded_getaddrinfo),
            patch.object(socket, 'gethostbyname', guarded_gethostbyname)]


def worker_main():
    """Точка входа worker-процесса под запретом сети (запускается тестом через python -c)."""
    log = Path(os.environ[LOG_ENV])

    def record(attempt):
        with log.open('a') as stream:
            stream.write(attempt + '\n')

    for guard in network_guards(record):
        guard.start()
    from app_backend.worker import main
    return main()


@unittest.skipUnless(SAMPLE.exists(), 'нет образца записи в runs/')
class OfflineAnalysisTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)
        self.log = self.folder / 'worker-network.log'
        self.log.touch()

    def tearDown(self):
        self.tmp.cleanup()

    def test_import_analysis_laps_and_sectors_stay_on_this_mac(self):
        from app_core.analysis_service import AnalysisService
        from app_core.jobs import Cancellation
        from app_core.library import Library
        from app_core.paths import Paths

        source = self.folder / SAMPLE.name
        shutil.copyfile(SAMPLE, source)  # runs/ только читаем.
        library = Library(Paths(self.folder / 'library'))
        service = AnalysisService(library)
        real_popen, workers, attempts = subprocess.Popen, [], []

        def popen(command, *args, **kwargs):
            if command[-1] == '--worker':
                workers.append(command)
                bootstrap = ('import sys; sys.path.insert(0, %r); '
                             'from test_offline_analysis import worker_main; sys.exit(worker_main())' % str(ROOT / 'tests'))
                command = [sys.executable, '-c', bootstrap]
            return real_popen(command, *args, **kwargs)

        guards = network_guards(attempts.append)
        try:
            with patch.dict(os.environ, {LOG_ENV: str(self.log)}), \
                 patch('app_core.analysis_service.subprocess.Popen', side_effect=popen):
                for guard in guards:
                    guard.start()
                try:
                    imported = service.import_files([source], Cancellation(), lambda *args, **kwargs: None)
                    results = imported[0] if isinstance(imported, tuple) else imported
                    session = library.sessions()[0]
                    metadata = library.metadata(session['id'])
                    eligible = [lap for lap in metadata['laps'] if lap.get('eligible')]
                    sample = library.sample(eligible[0].get('id') or session['id'] + ':' + str(eligible[0]['lap']))
                    draft = library.sector_reference(session['id'])
                    body = {key: draft[key] for key in ('reference', 'gates', 'sector_names')}
                    body.update(track_name='Offline track', name='Main', direction='clockwise', session_id=session['id'])
                    library.create_track_configuration(body)
                    library.recalculate_sectors(session['id'], Cancellation(), lambda *args, **kwargs: None)
                    sectors = library.session_sectors(session['id'])
                finally:
                    for guard in reversed(guards):
                        guard.stop()
        finally:
            library.close()
        self.assertTrue(results)
        self.assertEqual(len(workers), 1, 'Анализ должен идти в отдельном worker-процессе')
        self.assertEqual(session['status'], 'ready')
        self.assertTrue(eligible)
        self.assertTrue(len(sample['speed_kmh']) > 100 and len(sample['latitude_deg']) == len(sample['speed_kmh']))
        self.assertEqual(sectors['status'], 'ready')
        for lap in sectors['laps']:
            if lap.get('eligible'):
                self.assertEqual(sum(lap['sector_ms']), lap['duration_ms'])
        self.assertEqual(attempts, [], 'Сетевые обращения backend')
        self.assertEqual(self.log.read_text(), '', 'Сетевые обращения worker')

    def test_guard_refuses_remote_and_keeps_loopback(self):
        attempts = []
        guards = network_guards(attempts.append)
        for guard in guards:
            guard.start()
        try:
            with self.assertRaises(OSError):
                socket.create_connection(('example.com', 443), timeout=1)
            with socket.socket() as server:
                server.bind(('127.0.0.1', 0))
                server.listen(1)
                with socket.create_connection(server.getsockname(), timeout=1):
                    pass
        finally:
            for guard in reversed(guards):
                guard.stop()
        self.assertEqual(attempts, ['getaddrinfo example.com'])


if __name__ == '__main__':
    unittest.main()
