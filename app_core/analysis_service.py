"""Crash isolation: every decoder/device operation runs in a child process."""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import uuid

from .jobs import Cancellation, Cancelled
from .library import EXTENSIONS
from .paths import resources
from .session_info import recording_sort_key


# Live download progress fields that go into the job status and the API.
# device_retries: silent reconnects after a transient device error (device_service.RETRY_DELAYS).
TRANSFER_FIELDS = ('current', 'current_bytes', 'current_size', 'bytes_done', 'bytes_total', 'device_retries')

# Worker kinds that talk to the device. MyChron serves one connection at a time, so these never overlap.
DEVICE_KINDS = frozenset({'discovery', 'list', 'download'})
# Quiet time for the device after a device worker was cancelled or failed, before the next connection
# (01.12.2026: a list started right after a cancelled search got a reply meant for the search).
DEVICE_SETTLE_AFTER_ABORT = 1.0

# Share of one recording: copy into the library -> worker -> publish. Copying and
# publishing take hundredths of a second; the main time is the worker (see analysis_progress).
ANALYSIS_START, ANALYSIS_END = .03, .98


def analysis_fraction(counts):
    """Worker progress (analysis-progress.json) -> recording share; the stage goes in the job's stage field."""
    return ANALYSIS_START + (ANALYSIS_END - ANALYSIS_START) * min(1, max(0, counts.get('progress', 0)))


class AnalysisService:
    def __init__(self, library):
        self.library = library
        self.paths = library.paths
        self.device_lock = threading.Lock()
        self.device_ready_at = 0.0

    @contextlib.contextmanager
    def device_slot(self, cancel):
        """Exclusive device access; the previous device worker has exited and the device had its pause."""
        with self.device_lock:
            while (remaining := self.device_ready_at - time.monotonic()) > 0:
                cancel.check()
                time.sleep(min(.1, remaining))
            clean = False
            try:
                yield
                clean = True
            finally:
                if not clean:
                    self.device_ready_at = time.monotonic() + DEVICE_SETTLE_AFTER_ABORT

    def worker(self, request, cancel, on_progress=None, stage=None):
        if request['kind'] in DEVICE_KINDS:
            with self.device_slot(cancel):
                return self._worker(request, cancel, on_progress, stage)
        return self._worker(request, cancel, on_progress, stage)

    def _worker(self, request, cancel, on_progress=None, stage=None):
        stage = stage or self.paths.staging / uuid.uuid4().hex
        stage.mkdir()
        request.update(stage=str(stage), data_dir=str(self.paths.root))
        command = [sys.executable, '--worker'] if getattr(sys, 'frozen', False) else [sys.executable, '-m', 'app_backend', '--worker']
        environment = os.environ.copy()
        environment['PYTHONPATH'] = str(resources())
        environment['LAPSCOPE_DATA_DIR'] = str(self.paths.root)
        process = None
        try:
            with (stage / 'worker.log').open('wb') as log:
                process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=log, stderr=log,
                                           cwd=stage, env=environment)
                process.stdin.write(json.dumps(request).encode() + b'\n')
                process.stdin.close()
                progress_path = stage / ('analysis-progress.json' if request['kind'] == 'analyze' else 'download-progress.json')
                previous = None
                while True:
                    cancel.check()
                    finished = process.poll() is not None
                    if on_progress and progress_path.exists():
                        progress = json.loads(progress_path.read_text())
                        if progress != previous:
                            on_progress(progress)
                            previous = progress
                    if finished:
                        break
                    time.sleep(.1)
                cancel.check()
            result_path = stage / 'result.json'
            if not result_path.exists():
                raise RuntimeError('Обработчик завершился аварийно (код %s); оригинал сохранён' % process.returncode)
            result = json.loads(result_path.read_text())
            if process.returncode or result.get('error'):
                raise RuntimeError(result.get('error', 'Ошибка обработчика'))
            return result, stage
        except BaseException:
            if process is not None and process.poll() is None:
                # A device worker closes its connection on SIGTERM after the current exchange (worker.py).
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            # Retain a bounded diagnostic, never partially publish parser output.
            log = stage / 'worker.log'
            if log.exists():
                with log.open('rb') as stream:
                    diagnostic = stream.read(256 * 1024)
                (self.paths.logs / (stage.name + '.log')).write_bytes(diagnostic)
            if request.get('kind') != 'download':
                shutil.rmtree(stage, ignore_errors=True)
            raise

    def import_paths(self, paths, cancel, update, attributes=None):
        sources = []
        for value in paths:
            path = Path(value).expanduser().resolve()
            if path.is_dir():
                candidates = sorted(p for p in path.rglob('*') if p.is_file() and p.suffix.lower() in EXTENSIONS)
                # Old run folders contain both compressed originals and derived XRK.
                candidates = [p for p in candidates if p.suffix.lower() != '.xrk' or not any(p.with_suffix(ext).exists() for ext in ('.xrz', '.hrz'))]
                sources.extend(candidates)
            else:
                sources.append(path)
        if not sources:
            raise ValueError('Выбранная папка не содержит XRZ, HRZ или XRK')
        if len(sources) > 10000:
            raise ValueError('Выберите папку с не более 10000 записями')
        return self.import_result(*self.import_files(list(dict.fromkeys(sources)), cancel, update, attributes=attributes))

    def import_files(self, sources, cancel, update, remove_staged=False, attributes=None):
        results, errors = [], []
        for index, source in enumerate(sources):
            cancel.check()
            update(index / len(sources), 'Копирование: ' + source.name, stage='copy')
            row = None
            try:
                row, ready = self.library.ingest(source, cancel, attributes=attributes)
                if remove_staged:
                    try:
                        source.unlink()  # The library owns a verified copy now.
                    except OSError:
                        pass  # A leftover staging copy does not invalidate the original.
                if ready:
                    results.append({**self.library.describe(row), 'duplicate': True})
                    update((index + 1) / len(sources), 'Анализ: ' + source.name, stage=None)
                    continue
                self.library.state(row['id'], 'analyzing')
                update((index + ANALYSIS_START) / len(sources), 'Анализ: ' + source.name, stage='start')
                request = {'kind': 'analyze', 'source': str(self.paths.root / row['original']),
                           'manifest': json.loads((self.paths.manifests / (row['id'] + '.json')).read_text())}
                result, stage = self.worker(request, cancel, lambda counts: update(
                    (index + analysis_fraction(counts)) / len(sources), 'Анализ: ' + source.name,
                    stage=counts.get('stage') or 'start'))
                update((index + ANALYSIS_END) / len(sources), 'Анализ: ' + source.name, stage='save')
                try:
                    results.append(self.library.publish(row['id'], Path(result['output']), result['summary']))
                finally:
                    shutil.rmtree(stage, ignore_errors=True)
            except Cancelled:
                if row:
                    self.library.state(row['id'], 'interrupted', 'Анализ отменён; повторите импорт')
                raise
            except Exception as exc:
                if row:
                    self.library.state(row['id'], 'failed', str(exc))
                errors.append({'source_name': source.name, 'message': str(exc)})
            update((index + 1) / len(sources), 'Анализ: ' + source.name, stage=None)
        return results, errors

    @staticmethod
    def import_result(results, errors):
        if errors and not results:
            raise RuntimeError('; '.join(e['source_name'] + ': ' + e['message'] for e in errors))
        return {'sessions': sorted(results, key=lambda row: row.get('recording_sort_key', ''), reverse=True), 'errors': errors}

    def device(self, kind, body, cancel, update):
        update(0, {'discovery': 'Поиск MyChron', 'list': 'Чтение списка заездов', 'download': 'Скачивание заездов'}[kind])
        if kind == 'download':
            return self.download(body, cancel, update)
        result, stage = self.worker({'kind': kind, **body}, cancel)
        shutil.rmtree(stage, ignore_errors=True)
        if kind == 'list':
            result['sessions'] = sorted(({**row, 'recording_sort_key': recording_sort_key({'listing': row})}
                                         for row in result['sessions']),
                                        key=lambda row: row['recording_sort_key'], reverse=True)
        return result

    def download(self, body, cancel, update):
        stage = self.paths.staging / uuid.uuid4().hex
        tasks, results, errors = [], [], []
        names = []
        progress_lock = threading.Lock()
        analysis_progress = {}
        downloaded, total = 0, 1
        # Live transfer progress from the device worker: current file and bytes (see device_service).
        transfer = {}
        # Analysis stage of the current recording (None between recordings); shown after the transfer.
        analysis_stage = None

        def report_progress(message):
            if transfer.get('bytes_total'):
                received = min(1, transfer.get('bytes_done', 0) / transfer['bytes_total'])
            else:
                received = downloaded / total
            update(min(.99, .5 * received + .5 * sum(analysis_progress.values()) / total),
                   message, downloaded=downloaded, total=total, stage=analysis_stage, **transfer)

        def analysis_update(index, progress, message, stage=None):
            nonlocal analysis_stage
            with progress_lock:
                # Recording progress never goes back: the job scale stays monotonic.
                analysis_progress[index] = max(progress, analysis_progress.get(index, 0))
                analysis_stage = stage
                report_progress(message if downloaded == total else 'Скачивание заездов')

        try:
            with ThreadPoolExecutor(max_workers=1, thread_name_prefix='download-analysis') as decoder:
                def transfer_progress(counts):
                    nonlocal downloaded, total
                    with progress_lock:
                        downloaded, total = counts['downloaded'], counts['total']
                        transfer.update({key: counts[key] for key in TRANSFER_FIELDS if key in counts})
                        report_progress('Скачивание заездов')
                    if not names:
                        # The device worker validated and deduplicated this ordered list.
                        names.extend(dict.fromkeys(body['names']))
                    for name in names[len(tasks):downloaded]:
                        source = Path(counts['directory']) / name
                        index = len(tasks)
                        tasks.append(decoder.submit(self.import_files, [source], cancel,
                                                    lambda p, message, index=index, **details: analysis_update(
                                                        index, p, message, details.get('stage')),
                                                    remove_staged=True))

                self.worker({'kind': 'download', **body}, cancel, transfer_progress, stage=stage)
                for task in tasks:
                    cancel.check()
                    imported, failed = task.result()
                    results.extend(imported)
                    errors.extend(failed)
        except BaseException:
            # Both workers have stopped. Any original still in staging was
            # verified but not copied before cancellation or the transfer error.
            for source in stage.glob('device/*/downloads/*'):
                if source.suffix.lower() in EXTENSIONS:
                    try:
                        self.library.ingest(source, Cancellation())
                    except Exception:
                        pass  # Leave the stage available for recovery.
            raise
        if not any(stage.glob('device/*/downloads/*')):
            shutil.rmtree(stage, ignore_errors=True)
        return self.import_result(results, errors)

    def reanalyze(self, session_id, rpm, cancel, update):
        # Accept the legacy RPM option without persisting it: detection is automatic.
        manifest_path = self.paths.manifests / (session_id + '.json')
        with self.library.lock:
            row = self.library.row(session_id)
            manifest = json.loads(manifest_path.read_text())
            self.library.state(session_id, 'analyzing')
        message = 'Повторный анализ: ' + row['source_name']
        update(ANALYSIS_START, message, stage='start')
        stage = None
        try:
            result, stage = self.worker({'kind': 'analyze', 'source': str(self.paths.root / row['original']),
                                         'manifest': manifest}, cancel, lambda counts: update(
                                             analysis_fraction(counts), message, stage=counts.get('stage') or 'start'))
            update(ANALYSIS_END, message, stage='save')
            with self.library.lock:
                published = self.library.publish(session_id, Path(result['output']), result['summary'])
            return {'sessions': [published]}
        except BaseException as exc:
            self.library.state(session_id, 'ready' if row['derived'] else 'interrupted' if isinstance(exc, Cancelled) else 'failed', str(exc))
            raise
        finally:
            if stage:
                shutil.rmtree(stage, ignore_errors=True)
