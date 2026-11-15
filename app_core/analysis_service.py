"""Crash isolation: every decoder/device operation runs in a child process."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid

from .jobs import Cancellation, Cancelled
from .library import EXTENSIONS
from .paths import resources
from .session_info import recording_sort_key


class AnalysisService:
    def __init__(self, library):
        self.library = library
        self.paths = library.paths

    def worker(self, request, cancel, on_progress=None, stage=None):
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
                progress_path = stage / 'download-progress.json'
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
            update(index / len(sources), 'Копирование: ' + source.name)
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
                    continue
                self.library.state(row['id'], 'analyzing')
                update((index + .1) / len(sources), 'Анализ: ' + source.name)
                request = {'kind': 'analyze', 'source': str(self.paths.root / row['original']),
                           'manifest': json.loads((self.paths.manifests / (row['id'] + '.json')).read_text())}
                result, stage = self.worker(request, cancel)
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
        try:
            with ThreadPoolExecutor(max_workers=1, thread_name_prefix='download-analysis') as decoder:
                def transfer_progress(counts):
                    downloaded, total = counts['downloaded'], counts['total']
                    if not names:
                        # The device worker validated and deduplicated this ordered list.
                        names.extend(dict.fromkeys(body['names']))
                    for name in names[len(tasks):downloaded]:
                        source = Path(counts['directory']) / name
                        tasks.append(decoder.submit(self.import_files, [source], cancel,
                                                    lambda p, message: None, remove_staged=True))
                    update(.5 * downloaded / total, 'Скачивание заездов', downloaded=downloaded, total=total)

                self.worker({'kind': 'download', **body}, cancel, transfer_progress, stage=stage)
                for index, task in enumerate(tasks):
                    cancel.check()
                    update(.5 + .5 * index / len(tasks), 'Анализ: ' + names[index])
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
        update(.1, 'Повторный анализ: ' + row['source_name'])
        stage = None
        try:
            result, stage = self.worker({'kind': 'analyze', 'source': str(self.paths.root / row['original']),
                                         'manifest': manifest}, cancel)
            with self.library.lock:
                published = self.library.publish(session_id, Path(result['output']), result['summary'])
            return {'sessions': [published]}
        except BaseException as exc:
            self.library.state(session_id, 'ready' if row['derived'] else 'interrupted' if isinstance(exc, Cancelled) else 'failed', str(exc))
            raise
        finally:
            if stage:
                shutil.rmtree(stage, ignore_errors=True)
