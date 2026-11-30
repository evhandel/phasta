"""Ход анализа в worker: этапы, доли шкалы и запись analysis-progress.json с троттлингом.

Файл читает родитель (AnalysisService.worker) раз в 0,1 с и передаёт в задание как
progress + stage. Здесь нет ничего, что влияет на результаты анализа.
"""
import hashlib
import os
from pathlib import Path
import sys
import threading
import time

from .library import write_json


# Ключи этапов, которые видит интерфейс (подписи — web/app.js, analysisStageLabel).
# copy и save выставляет AnalysisService, остальные — worker и telemetry.analyze.
STAGES = ('copy', 'start', 'fonts', 'read', 'channels', 'export', 'preview', 'laps', 'save')

# Доли шкалы worker по замерам (docs/LOCAL_APP.md, «Ход анализа»): запуск процесса и
# импорт библиотек, telemetry.analyze, данные кругов для просмотрщика. fonts есть только
# при пустом кеше шрифтов matplotlib: однократная сборка (~14 с) без собственного хода.
WEIGHTS = {'start': 15, 'fonts': 150, 'analyze': 75, 'payload': 10}


class AnalysisProgress:
    """Монотонный ход 0..1 с названием этапа.

    Смена этапа и финал пишутся сразу (значение перед долгим непрерываемым шагом не
    теряется), ход внутри этапа — не чаще interval; отложенное значение дописывает
    flush() из фонового потока, так что файл отстаёт от работы не больше чем на interval.
    """

    def __init__(self, path, *, fonts=False, interval=.1, clock=time.monotonic, write=write_json):
        parts = ['start'] + (['fonts'] if fonts else []) + ['analyze', 'payload']
        total, position, self.spans = sum(WEIGHTS[part] for part in parts), 0, {}
        for part in parts:
            self.spans[part] = (position / total, (position + WEIGHTS[part]) / total)
            position += WEIGHTS[part]
        self.path, self.interval, self.clock, self._write = path, interval, clock, write
        self.lock = threading.Lock()
        self.value, self.stage, self.written, self.written_at = 0.0, None, None, None

    def span(self, part):
        return self.spans[part]

    def part(self, name):
        """Функция хода внутри части шкалы worker: 0..1 → её отрезок общей шкалы."""
        start, end = self.spans[name]
        return lambda value: self.report(start + (end - start) * min(1, max(0, value)))

    def enter(self, stage, value=None):
        with self.lock:
            self.stage = stage
            if value is not None:
                self.value = max(self.value, min(1, value))
            self._flush_locked(force=True)

    def report(self, value):
        with self.lock:
            self.value = max(self.value, min(1, value))
            self._flush_locked(force=self.value >= 1)

    def flush(self):
        with self.lock:
            self._flush_locked(force=False)

    def _flush_locked(self, force):
        snapshot = {'progress': round(self.value, 4), 'stage': self.stage}
        if snapshot == self.written:
            return
        now = self.clock()
        if force or self.written_at is None or now - self.written_at >= self.interval:
            self._write(self.path, snapshot)
            self.written, self.written_at = snapshot, now


def start_flusher(progress, stop):
    """Фоновый дописчик отложенного значения; останавливается событием stop."""
    def run():
        while not stop.wait(progress.interval):
            progress.flush()
    thread = threading.Thread(target=run, name='analysis-progress', daemon=True)
    thread.start()
    return thread


def matplotlib_cache_ready(paths):
    """Готов ли кеш шрифтов matplotlib; в собранном .app — делает его постоянным.

    Runtime-hook PyInstaller (pyi_rth_mplconfig) ставит MPLCONFIGDIR во временный каталог,
    и каждый worker заново строил кеш шрифтов (~14 с на запись, этап «Схема трассы»).
    В .app пути шрифтов неизменны, поэтому кеш хранится в каталоге кешей приложения,
    отдельно для каждого расположения бандла: устаревшие пути matplotlib не увидит.
    """
    if getattr(sys, 'frozen', False):
        base = Path(os.environ.get('XDG_CACHE_HOME') or paths.cache)
        bundle = str(Path(sys.executable).resolve().parent).encode()
        folder = base / ('matplotlib-' + hashlib.sha256(bundle).hexdigest()[:12])
        try:
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.environ['MPLCONFIGDIR'] = str(folder)
        except OSError:
            pass  # Остаётся временный каталог PyInstaller: медленно, но корректно.
    folder = os.environ.get('MPLCONFIGDIR')
    return bool(folder) and any(Path(folder).glob('fontlist-v*.json'))
