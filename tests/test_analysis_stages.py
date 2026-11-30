"""Analysis stages and precise progress: shares, write throttling, the stage field in a job."""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from app_core import analysis_progress
from app_core.analysis_progress import AnalysisProgress, STAGES, matplotlib_cache_ready
from app_core.analysis_service import ANALYSIS_END, ANALYSIS_START, AnalysisService
from app_core.jobs import Cancellation, Jobs
from app_core.library import Library
from app_core.paths import Paths

ROOT = Path(__file__).resolve().parents[1]
SAMPLE = ROOT / 'runs/20261027T172437.643394Z/downloads/a_0200.hrz'


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


class ProgressWriterTests(unittest.TestCase):
    def tracker(self, **options):
        self.writes, self.clock = [], Clock()
        return AnalysisProgress(Path('unused.json'), clock=self.clock,
                                write=lambda path, value: self.writes.append(dict(value)), **options)

    def test_stage_changes_are_written_at_once_and_inner_progress_is_throttled(self):
        tracker = self.tracker()
        tracker.enter('start', 0)
        inner = tracker.part('analyze')
        tracker.enter('read')
        for step in range(1, 50):  # A dense stream of callbacks within 0.1 s.
            self.clock.now = step * .001
            inner(step / 100)
        self.assertEqual([w['stage'] for w in self.writes], ['start', 'read'])
        # The last value before a long step is not lost: flush() writes it out.
        self.clock.now = .2
        tracker.flush()
        self.assertEqual(self.writes[-1]['stage'], 'read')
        self.assertAlmostEqual(self.writes[-1]['progress'], tracker.span('analyze')[0] + .49 * (
            tracker.span('analyze')[1] - tracker.span('analyze')[0]), places=3)
        tracker.flush()  # No changes means no write.
        self.assertEqual(len(self.writes), 3)
        # A stage change right after a write does not wait for the interval.
        tracker.enter('preview')
        self.assertEqual(self.writes[-1]['stage'], 'preview')
        tracker.report(1)
        self.assertEqual(self.writes[-1]['progress'], 1)

    def test_progress_is_monotonic_and_bounded(self):
        tracker = self.tracker()
        tracker.enter('start', .5)
        tracker.report(.2)
        tracker.report(7)
        values = [w['progress'] for w in self.writes]
        self.assertEqual(values, sorted(values))
        self.assertEqual(max(values), 1)

    def test_spans_cover_the_scale_and_fonts_take_the_main_share_when_cold(self):
        for fonts in (False, True):
            tracker = self.tracker(fonts=fonts)
            spans = list(tracker.spans.values())
            self.assertEqual(spans[0][0], 0)
            self.assertAlmostEqual(spans[-1][1], 1)
            for (_, end), (start, _) in zip(spans, spans[1:]):
                self.assertAlmostEqual(end, start)
        self.assertNotIn('fonts', self.tracker().spans)
        start, end = self.tracker(fonts=True).span('fonts')
        self.assertGreater(end - start, .5)

    def test_flusher_writes_the_pending_value(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'analysis-progress.json'
            tracker = AnalysisProgress(path, interval=.02)
            tracker.enter('read', .1)
            tracker.report(.3)  # Within the interval: deferred.
            stop = threading.Event()
            analysis_progress.start_flusher(tracker, stop)
            try:
                for _ in range(100):
                    if json.loads(path.read_text())['progress'] == .3:
                        break
                    time.sleep(.01)
            finally:
                stop.set()
            self.assertEqual(json.loads(path.read_text()), {'progress': .3, 'stage': 'read'})


class MatplotlibCacheTests(unittest.TestCase):
    def test_frozen_worker_keeps_font_cache_between_runs(self):
        with tempfile.TemporaryDirectory() as folder:
            paths = Paths(Path(folder) / 'library')
            bundle = Path(folder) / 'Phasta.app/Contents/MacOS'
            bundle.mkdir(parents=True)
            environment = {'MPLCONFIGDIR': str(Path(folder) / 'pyinstaller-temp'),
                           'XDG_CACHE_HOME': str(Path(folder) / 'caches')}
            with patch.dict(os.environ, environment), patch.object(sys, 'frozen', True, create=True), \
                    patch.object(sys, 'executable', str(bundle / 'phasta-backend')):
                self.assertFalse(matplotlib_cache_ready(paths))
                target = Path(os.environ['MPLCONFIGDIR'])
                self.assertEqual(target.parent, Path(folder) / 'caches')
                self.assertTrue(target.name.startswith('matplotlib-'))
                (target / 'fontlist-v390.json').write_text('{}')
                self.assertTrue(matplotlib_cache_ready(paths))
                self.assertEqual(Path(os.environ['MPLCONFIGDIR']), target)

    def test_development_run_keeps_configured_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            with patch.dict(os.environ, {'MPLCONFIGDIR': folder}):
                self.assertFalse(matplotlib_cache_ready(Paths(Path(folder) / 'library')))
                self.assertEqual(os.environ['MPLCONFIGDIR'], folder)


class ServiceStageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)
        self.service = AnalysisService(self.library)
        self.updates = []

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def update(self, progress, message, **details):
        self.updates.append((progress, message, details.get('stage')))

    def decoder(self, request, cancel, on_progress=None, stage=None):
        for value, name in ((0, 'start'), (.3, 'read'), (.5, 'export'), (.6, 'preview'), (.95, 'laps'), (1, 'laps')):
            on_progress({'progress': value, 'stage': name})
        stage = self.paths.staging / Path(request['source']).stem
        output = stage / 'output'
        output.mkdir(parents=True)
        return {'output': str(output), 'summary': {}}, stage

    def test_import_reports_stages_in_order_and_publication_last(self):
        source = Path(self.tmp.name) / 'a.xrz'
        source.write_bytes(b'recording')
        with patch.object(self.service, 'worker', side_effect=self.decoder):
            self.service.import_paths([source], Cancellation(), self.update)
        values = [value for value, _, _ in self.updates]
        self.assertEqual(values, sorted(values))
        stages = [stage for _, _, stage in self.updates]
        self.assertEqual(stages, ['copy', 'start', 'start', 'read', 'export', 'preview', 'laps', 'laps', 'save', None])
        self.assertTrue(all(stage in STAGES for stage in stages if stage))
        # End of the worker is not 100% yet: publishing is still ahead.
        self.assertAlmostEqual(self.updates[-3][0], ANALYSIS_END)
        self.assertAlmostEqual(self.updates[1][0], ANALYSIS_START)
        self.assertEqual(self.updates[-1][0], 1)

    def test_reanalysis_and_download_carry_the_stage(self):
        source = Path(self.tmp.name) / 'a.xrz'
        source.write_bytes(b'recording')
        with patch.object(self.service, 'worker', side_effect=self.decoder):
            session = self.service.import_paths([source], Cancellation(), self.update)['sessions'][0]
            self.updates.clear()
            self.service.reanalyze(session['id'], None, Cancellation(), self.update)
        self.assertEqual([stage for _, _, stage in self.updates][0], 'start')
        self.assertIn('preview', [stage for _, _, stage in self.updates])
        self.assertEqual(self.updates[-1][2], 'save')
        self.assertLess(max(value for value, _, _ in self.updates), 1)

        snapshots = []

        def worker(request, cancel, on_progress=None, stage=None):
            if request['kind'] == 'analyze':
                return self.decoder(request, cancel, on_progress, stage)
            directory = stage / 'device' / 'run' / 'downloads'
            directory.mkdir(parents=True)
            (directory / 'b.xrz').write_bytes(b'other recording')
            on_progress({'directory': str(directory), 'downloaded': 1, 'total': 1})
            return {}, stage

        with patch.object(self.service, 'worker', side_effect=worker):
            self.service.download({'names': ['b.xrz']}, Cancellation(),
                                  lambda progress, message, **details: snapshots.append((progress, details.get('stage'))))
        self.assertIn('preview', [stage for _, stage in snapshots])
        values = [value for value, _ in snapshots]
        self.assertEqual(values, sorted(values))
        self.assertLess(values[-1], 1)

    def test_job_status_exposes_stage(self):
        jobs = Jobs(self.library)
        seen = threading.Event()

        def operation(cancel, update):
            update(.4, 'Анализ: a.xrz', stage='preview')
            seen.set()
            time.sleep(.2)
            return {}

        try:
            job = jobs.submit('import', operation)
            self.assertTrue(seen.wait(2))
            stored = next(item for item in self.library.jobs() if item['id'] == job['id'])
            self.assertEqual((stored['stage'], stored['progress']), ('preview', .4))
        finally:
            jobs.close()


@unittest.skipUnless(SAMPLE.exists(), 'no sample recording in runs/')
class TelemetryStageTests(unittest.TestCase):
    def test_analyze_reports_named_stages_without_changing_results(self):
        import pyarrow.parquet as pq
        import telemetry
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / SAMPLE.name
            shutil.copyfile(SAMPLE, source)  # runs/ is read-only.
            events = []
            output, summary = telemetry.analyze(source, Path(folder) / 'with', manifest={},
                                                on_progress=lambda value: events.append(('value', value)),
                                                on_stage=lambda name: events.append(('stage', name)))
            plain, plain_summary = telemetry.analyze(source, Path(folder) / 'plain', manifest={})
            stages = [name for kind, name in events if kind == 'stage']
            self.assertEqual(stages, list(telemetry.ANALYZE_STAGES))
            values = [value for kind, value in events if kind == 'value']
            self.assertEqual(values, sorted(values))
            self.assertEqual((values[0], values[-1]), (0, 1))
            # Each stage starts at its own share of the scale.
            for index, (kind, name) in enumerate(events):
                if kind == 'stage':
                    self.assertAlmostEqual(events[index - 1][1], telemetry.ANALYZE_STAGES[name][0])
            self.assertTrue(pq.read_table(output / 'gps.parquet').equals(pq.read_table(plain / 'gps.parquet')))
            for key in ('laps', 'best_full_lap', 'quality', 'validation', 'lap_count'):
                self.assertEqual(summary[key], plain_summary[key])


if __name__ == '__main__':
    unittest.main()
