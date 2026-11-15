"""Session labels use the recording's start clock, never its import timestamp."""
import json
from pathlib import Path
import tempfile
import unittest

from app_core.jobs import Cancellation
from app_core.library import Library
from app_core.paths import Paths
from app_core.session_info import recording_start_time


class SessionStartTests(unittest.TestCase):
    def test_device_listing_then_recording_clock(self):
        self.assertEqual(recording_start_time({'listing': {'hour': '00:45:01'}, 'metadata': {'Log Time': '00:45:00'}}), '00:45:01')
        self.assertEqual(recording_start_time({'metadata': {'Log Time': '12:34:06'}}), '12:34:06')
        self.assertEqual(recording_start_time({'listing': {'hour': ' 9:05 '}}), '09:05')
        self.assertEqual(recording_start_time({'listing': {'hour': '25:00:00'}, 'metadata': {'Log Time': '11:14:26'}}), '11:14:26')

    def test_missing_or_invalid_time_does_not_invent_start(self):
        for value in ('24:00:00', '12:60:00', '12:00:60', '', None, 123, 'Odo 43:25:43'):
            with self.subTest(value=value):
                self.assertEqual(recording_start_time({'listing': {'hour': value}, 'created': 1790000000, 'metadata': {'Odo/System Time': '43:25:43'}}), '')
        self.assertEqual(recording_start_time({'listing': [], 'metadata': []}), '')

    def test_old_library_rows_and_viewer_metadata_gain_start_time_without_reanalysis(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = Paths(Path(tmp) / 'library')
            library = Library(paths)
            try:
                source = Path(tmp) / 'recording.xrz'
                source.write_bytes(b'recorded original')
                row, _ = library.ingest(source, Cancellation())
                output = paths.staging / 'fixture'
                output.mkdir()
                (output / 'viewer-metadata.json').write_text(json.dumps({'session_id': row['id'], 'laps': []}))
                library.publish(row['id'], output, {'date': '09/18/2026', 'metadata': {'Log Time': '12:34:06'}})
                self.assertEqual(library.sessions()[0]['start_time'], '12:34:06')
                self.assertEqual(library.metadata(row['id'])['start_time'], '12:34:06')
                self.assertEqual(library.sessions()[0]['date'], '09/18/2026')
                self.assertEqual((paths.root / row['original']).read_bytes(), b'recorded original')
            finally:
                library.close()


if __name__ == '__main__':
    unittest.main()
