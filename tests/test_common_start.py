"""Source privacy, export ownership and the shared absolute/relative length rule."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import comparison
from app_core.common_start import build_source, read_source


class CommonStartTests(unittest.TestCase):
    def fixture(self):
        gps = {'time_ms': np.array([0., 100., 200.]), 'speed_m_s': np.ones(3)*10,
               'latitude_deg': np.ones(3)*44, 'longitude_deg': np.array([12., 12.00001, 12.00002]),
               'valid_for_analysis': np.array([True, True, True]), 'quality_flags': np.zeros(3, dtype=int)}
        summary = {'source': '/private/path/not/exported', 'attributes': {'notes': 'private note'},
                   'quality': {'gap_threshold_ms': 200}, 'laps': [
                       {'lap': 1, 'type': 'full', 'start_ms': 0, 'end_ms': 200, 'duration_ms': 200, 'time': '0:00.200'}],
                   'rpm': {'available': True, 'gap_threshold_ms': 200}, 'temperatures': {}}
        return summary, gps

    def test_source_only_contains_needed_data_preserves_bad_gps_and_sanitizes_channels(self):
        summary, gps = self.fixture()
        gps['latitude_deg'][1] = np.nan
        gps['quality_flags'][2] = 1
        rpm = {'time_ms': np.array([0., 100., 200.]), 'rpm': np.array([0., -1., 1000.]),
               'valid_for_analysis': np.ones(3, dtype=bool), 'quality_flags': np.zeros(3, dtype=int)}
        result = build_source(summary, gps, rpm)
        text = json.dumps(result, allow_nan=False)
        self.assertNotIn('/private', text)
        self.assertNotIn('private note', text)
        self.assertEqual(result['gps']['latitude_deg'], [44., None, 44.])
        self.assertEqual(result['gps']['valid'], [True, True, False])
        self.assertEqual(result['channels']['rpm']['values'], [0., None, 1000.])
        self.assertEqual(set(result['laps'][0]), {'lap', 'type', 'start_ms', 'end_ms'})

    def test_existing_parquet_source_is_read_without_reanalysis_or_writes(self):
        summary, gps = self.fixture()
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / 'summary.json').write_text(json.dumps(summary))
            pq.write_table(pa.table(gps), folder / 'gps.parquet')
            before = {p.name: p.read_bytes() for p in folder.iterdir()}
            result = read_source(folder)
            self.assertEqual(result['gps']['time_ms'], [0., 100., 200.])
            self.assertEqual({p.name: p.read_bytes() for p in folder.iterdir()}, before)

    def test_batch_cli_report_preserves_source_when_regenerating_location_viewers(self):
        import telemetry
        summary, gps = self.fixture()
        summary.update(track='Test', date='today', source_name='test.xrk', full_lap_count=1,
                       lap_count=1, best_full_lap=summary['laps'][0], sha256='one',
                       validation_passed=None, validation={}, max_gps_speed_kmh=36,
                       rpm={'available': False})
        summary['quality'].update(nominal_hz=10, rejected_samples=0)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / 'recording'
            folder.mkdir()
            pq.write_table(pa.table(gps), folder / 'gps.parquet')
            telemetry.report(root, [(folder, summary)], [])
            text = (folder / 'compare.html').read_text()
            embedded = json.loads(text.split('<script id="comparison-data" type="application/json">')[1].split('</script>')[0])
            self.assertNotIn('common_start_source', embedded)
            self.assertEqual(embedded['sessions'][0]['common_start_source']['gps']['time_ms'], [0., 100., 200.])
            self.assertTrue((root / 'index.html').is_file())

    def test_python_length_rule_matches_short_and_long_track_boundaries(self):
        lap = {'length_m': 100, 'latitude_deg': [44., 44.], 'longitude_deg': [12., 12.]}
        for x, y, expected in [(100,120,True),(100,120.001,False),(970,1000,True),
                               (969.999,1000,False),(647,667,True),(646.98,667,False)]:
            with self.subTest(x=x,y=y):
                a, b = {**lap, 'length_m': x}, {**lap, 'length_m': y}
                self.assertEqual(comparison.pair_metrics(a,b)['eligible'], expected)
                self.assertEqual(comparison.pair_metrics(b,a)['eligible'], expected)

    def test_combined_export_embeds_recording_source_once_per_session(self):
        summary, gps = self.fixture()
        summary.update(track='Test', date='today', source_name='test.xrk', full_lap_count=1,
                       best_full_lap=summary['laps'][0], sha256='one')
        payload = comparison.build_payload(summary, gps)
        payload['common_start_source'] = build_source(summary, gps)
        before = copy.deepcopy(payload)
        combined = comparison.location_payload([payload], 'one')
        self.assertNotIn('common_start_source', {k:v for k,v in combined.items() if k!='sessions'})
        self.assertEqual(combined['sessions'][0]['common_start_source'], payload['common_start_source'])
        self.assertEqual(payload, before)
        text = comparison.render_payload(combined)
        embedded = json.loads(text.split('<script id="comparison-data" type="application/json">')[1].split('</script>')[0])
        self.assertEqual(embedded['sessions'][0]['common_start_source']['version'], 1)
        self.assertIn('PhastaCommonStart', text)
        self.assertNotIn('@@COMMON_START_JS@@', text)


if __name__ == '__main__':
    unittest.main()
