"""Analysis progress in the worker: stages, scale shares and throttled writing of analysis-progress.json.

The parent (AnalysisService.worker) reads the file every 0.1 s and passes it to the job as
progress + stage. Nothing here affects the analysis results.
"""
import hashlib
import os
from pathlib import Path
import sys
import threading
import time

from .library import write_json


# Stage keys the interface sees (labels are in web/app.js, analysisStageLabel).
# copy and save are set by AnalysisService, the rest by the worker and telemetry.analyze.
STAGES = ('copy', 'start', 'fonts', 'read', 'channels', 'export', 'preview', 'laps', 'save')

# Worker scale shares from measurements (docs/LOCAL_APP.md, "Ход анализа"): process start and
# library imports, telemetry.analyze, lap data for the viewer. fonts exists only
# with an empty matplotlib font cache: a one-time build (~14 s) with no progress of its own.
WEIGHTS = {'start': 15, 'fonts': 150, 'analyze': 75, 'payload': 10}


class AnalysisProgress:
    """Monotonic progress 0..1 with a stage name.

    A stage change and the final value are written immediately (the value before a long
    uninterruptible step is not lost); progress within a stage is written at most every interval; a deferred value is written by
    flush() from a background thread, so the file lags behind the work by at most interval.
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
        """Progress function within a part of the worker scale: 0..1 -> its segment of the overall scale."""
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
    """Background writer of the deferred value; stopped by the stop event."""
    def run():
        while not stop.wait(progress.interval):
            progress.flush()
    thread = threading.Thread(target=run, name='analysis-progress', daemon=True)
    thread.start()
    return thread


def matplotlib_cache_ready(paths):
    """Whether the matplotlib font cache is ready; in the built .app, makes it persistent.

    The PyInstaller runtime hook (pyi_rth_mplconfig) sets MPLCONFIGDIR to a temporary directory,
    and every worker rebuilt the font cache (~14 s per recording, the "Схема трассы" stage).
    In the .app the font paths are stable, so the cache is kept in the app's cache directory,
    separately for each bundle location: matplotlib will not see stale paths.
    """
    if getattr(sys, 'frozen', False):
        base = Path(os.environ.get('XDG_CACHE_HOME') or paths.cache)
        bundle = str(Path(sys.executable).resolve().parent).encode()
        folder = base / ('matplotlib-' + hashlib.sha256(bundle).hexdigest()[:12])
        try:
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.environ['MPLCONFIGDIR'] = str(folder)
        except OSError:
            pass  # The PyInstaller temporary directory stays: slow, but correct.
    folder = os.environ.get('MPLCONFIGDIR')
    return bool(folder) and any(Path(folder).glob('fontlist-v*.json'))
