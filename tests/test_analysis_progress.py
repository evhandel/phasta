"""Analysis progress must reach jobs during work, including pipelined downloads."""
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from app_core.analysis_service import AnalysisService
from app_core.jobs import Cancellation, Cancelled
from app_core.library import Library
from app_core.paths import Paths


class AnalysisProgressTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.paths = Paths(Path(self.tmp.name) / 'library')
        self.library = Library(self.paths)
        self.service = AnalysisService(self.library)
        self.values = []

    def tearDown(self):
        self.library.close()
        self.tmp.cleanup()

    def update(self, progress, message, **details):
        self.values.append(progress)

    def source(self, name):
        source = Path(self.tmp.name) / name
        source.write_bytes(name.encode())
        return source

    def decoder(self, request, cancel, on_progress=None, stage=None, fractions=(0, .25, .6, 1)):
        before = len(self.values)
        for fraction in fractions:
            on_progress({'progress': fraction})
        self.assertGreater(self.values[-1], self.values[before])
        self.assertLess(self.values[-1], 1, 'publication is still pending')
        stage = self.paths.staging / Path(request['source']).stem
        output = stage / 'output'
        output.mkdir(parents=True)
        return {'output': str(output), 'summary': {}}, stage

    def test_import_batch_and_reanalysis_report_before_publication(self):
        with patch.object(self.service, 'worker', side_effect=self.decoder):
            result = self.service.import_paths([self.source('a.xrz'), self.source('b.xrz')],
                                               Cancellation(), self.update)
            self.assertEqual(len(result['sessions']), 2)
            self.assertEqual(self.values, sorted(self.values))
            self.assertEqual(self.values[-1], 1)
            self.values.clear()
            self.service.reanalyze(result['sessions'][0]['id'], None, Cancellation(), self.update)
            self.assertEqual(self.values, sorted(self.values))
            self.assertGreater(len(set(self.values)), 3)

    def test_cancel_does_not_report_completion(self):
        def decoder(request, cancel, on_progress=None):
            on_progress({'progress': .4})
            cancel.event.set()
            cancel.check()

        with patch.object(self.service, 'worker', side_effect=decoder):
            with self.assertRaises(Cancelled):
                self.service.import_paths([self.source('cancel.xrz')], Cancellation(), self.update)
        self.assertLess(max(self.values), 1)
        self.assertEqual(self.library.sessions()[0]['status'], 'interrupted')

    def test_download_progress_includes_analysis_before_and_after_transfer(self):
        analyzing, transferred = threading.Event(), threading.Event()
        snapshots = []

        def update(progress, message, **details):
            self.update(progress, message)
            snapshots.append((progress, details.get('downloaded')))

        def worker(request, cancel, on_progress=None, stage=None):
            if request['kind'] == 'analyze':
                on_progress({'progress': .4})
                analyzing.set()
                self.assertTrue(transferred.wait(2))
                return self.decoder(request, cancel, on_progress, stage, fractions=(.6, .8, 1))
            directory = stage / 'device' / 'run' / 'downloads'
            directory.mkdir(parents=True)
            for index, name in enumerate(('a.xrz', 'b.xrz'), 1):
                # Second file exercises the duplicate completion path.
                (directory / name).write_bytes(b'same recording')
                on_progress({'directory': str(directory), 'downloaded': index, 'total': 2})
                self.assertTrue(analyzing.wait(2))
            transferred.set()
            return {}, stage

        with patch.object(self.service, 'worker', side_effect=worker):
            result = self.service.download({'names': ['a.xrz', 'a.xrz', 'b.xrz']}, Cancellation(), update)
        self.assertEqual(result['errors'], [])
        self.assertTrue(result['sessions'][1]['duplicate'])
        self.assertTrue(any(value > .25 and count == 1 for value, count in snapshots))
        self.assertGreater(len({value for value, count in snapshots if count == 2}), 3)
        self.assertEqual(self.values, sorted(self.values))
        self.assertLess(self.values[-1], 1)
