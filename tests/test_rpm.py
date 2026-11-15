"""RPM clocks, missing signal and distance alignment must not corrupt GPS."""
import contextlib
import copy
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from libxrk import LogFile
import rpm
import comparison as c
import telemetry as t
from test_telemetry import gps_table
from test_comparison import fixture, summary


def log_with_rpm(times, values, unit='rpm'):
    return LogFile({'RPM': gps_table('RPM', unit, times, values)}, pa.table({}), {}, 'test')


def analysis_log(rpm_channel):
    gps, lap = fixture()
    times = gps['time_ms'].astype(int)
    channels = {
        'GPS Latitude': gps_table('GPS Latitude', 'deg', times, gps['latitude_deg']),
        'GPS Longitude': gps_table('GPS Longitude', 'deg', times, gps['longitude_deg']),
        'GPS Speed': gps_table('GPS Speed', 'm/s', times, gps['speed_m_s']),
    }
    if rpm_channel is not None:
        channels['RPM'] = rpm_channel
    laps = pa.table({'num': [0], 'start_time': [lap['start_ms']],
                     'end_time': [lap['end_ms']], 'lap_type': ['full']})
    return LogFile(channels, laps, {'Venue': 'Test'}, 'test')


class RpmTests(unittest.TestCase):
    def test_first_analysis_exports_rpm_without_opt_in_even_with_legacy_false(self):
        times = np.arange(25, 2025, 50)
        values = np.arange(40) * 100 + 1000
        log = analysis_log(gps_table('RPM', 'rpm', times, values))
        for manifest in ({}, {'sensors': {'rpm': False}, 'user_reported_device': 'MyChron 6'},
                         {'sensors': {'rpm': True}, 'user_reported_device': 'MyChron 5S'}):
            with self.subTest(manifest=manifest), tempfile.TemporaryDirectory() as directory:
                source = Path(directory) / 'first.xrz'
                source.write_bytes(b'test recording')
                with patch.object(t, 'read_log', return_value=(log, [])):
                    output, result = t.analyze(source, Path(directory) / 'analysis', manifest=manifest)
                self.assertTrue(result['rpm']['available'])
                saved = pq.read_table(output / 'rpm.parquet').to_pydict()
                self.assertEqual(saved['time_ms'], times.tolist())
                self.assertEqual(saved['rpm'], values.tolist())
                self.assertTrue((output / 'rpm.csv').exists())
                self.assertTrue((output / 'preview.png').exists())
                self.assertTrue((output / 'compare.html').exists())
                gps = pq.read_table(output / 'gps.parquet').to_pydict()
                payload = c.build_payload(result, {k: np.array(v) for k, v in gps.items()},
                                          {k: np.array(v) for k, v in saved.items()})
                self.assertEqual(payload['laps'][0]['rpm_coverage'], 1)
                self.assertEqual(payload['laps'][0]['rpm'][0], 1000)
                self.assertEqual(payload['laps'][0]['rpm'][-1], 4800)

    def test_missing_or_unusable_rpm_silently_keeps_gps_and_removes_stale_exports(self):
        channels = [None, gps_table('RPM', 'rpm', [], []),
                    gps_table('RPM', 'rpm', [0, 50], [0, 0]),
                    gps_table('RPM', 'rpm', [0, 50], [np.nan, -1]),
                    gps_table('RPM', 'Hz', [0, 50], [1000, 2000]),
                    gps_table('RPM', 'rpm', [0, 0], [1000, 2000])]
        baseline = None
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'recording.xrz'
            source.write_bytes(b'test recording')
            import hashlib
            output = Path(directory) / 'analysis' / ('recording-' + hashlib.sha256(source.read_bytes()).hexdigest()[:10])
            output.mkdir(parents=True)
            for channel in channels:
                with self.subTest(channel=channel):
                    for name in ('rpm.csv', 'rpm.parquet'):
                        (output / name).write_bytes(b'stale RPM')
                    stdout, stderr = io.StringIO(), io.StringIO()
                    with patch.object(t, 'read_log', return_value=(analysis_log(channel), [])), \
                            contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                        _, result = t.analyze(source, output.parent, manifest={})
                    self.assertEqual(stdout.getvalue(), '')
                    self.assertEqual(stderr.getvalue(), '')
                    self.assertFalse(result['rpm']['available'])
                    self.assertFalse((output / 'rpm.parquet').exists())
                    self.assertFalse((output / 'rpm.csv').exists())
                    self.assertTrue((output / 'compare.html').exists())
                    gps = pq.read_table(output / 'gps.parquet').to_pydict()
                    payload = c.build_payload(result, {k: np.array(v) for k, v in gps.items()})
                    self.assertTrue(payload['laps'][0]['eligible'])
                    self.assertNotIn('rpm', payload['laps'][0])
                    if baseline is None:
                        baseline = payload['laps'][0]
                    self.assertEqual(payload['laps'][0], baseline)

    def test_automatic_detection_units_quality_and_native_clock(self):
        log = log_with_rpm([0, 50, 100, 150, 200], [0, 1000, np.nan, -2, 12000])
        arrays, info = rpm.extract_rpm(log)
        self.assertEqual(info['nominal_hz'], 20)
        self.assertTrue(info['available'])
        self.assertEqual(info['max_rpm'], 12000)
        np.testing.assert_array_equal(arrays['quality_flags'], [0, 0, 1, 2, 0])
        np.testing.assert_array_equal(arrays['rpm'], [0, 1000, np.nan, -2, 12000])
        self.assertIsNone(rpm.extract_rpm(log_with_rpm([0, 50], [1, 2], 'Hz'))[0])
        self.assertFalse(rpm.extract_rpm(log_with_rpm([0, 50], [0, 0]))[1]['available'])
        self.assertFalse(rpm.extract_rpm(log_with_rpm([0, 0, 50], [1, 2, 3]))[1]['available'])
        self.assertFalse(rpm.extract_rpm(LogFile({}, pa.table({}), {}, 'empty'))[1]['available'])

    def test_hold_previous_sample_no_smoothing_or_extrapolation(self):
        arrays, _ = rpm.extract_rpm(log_with_rpm([0, 50, 100], [0, 1000, 2000]))
        actual = rpm.sample_rpm(arrays, [-1, 0, 25, 50, 75, 100, 101])
        np.testing.assert_array_equal(actual, [np.nan, 0, 0, 1000, 1000, 2000, np.nan])

    def test_gaps_invalid_samples_and_grid_jumps_remain_missing(self):
        arrays, _ = rpm.extract_rpm(log_with_rpm([0, 50, 100, 500, 550, 600], [1000, np.nan, 2000, 3000, 4000, 5000]))
        values = rpm.sample_rpm(arrays, [-1, 0, 25, 50, 75, 100, 250, 500, 550, 575, 600, 601])
        np.testing.assert_array_equal(values, [np.nan, 1000, np.nan, np.nan, np.nan, np.nan, np.nan, np.nan, 4000, 4000, 5000, np.nan])
        self.assertTrue(np.isnan(rpm.sample_rpm(arrays, [0, 550])[1]))
        bad, _ = rpm.extract_rpm(log_with_rpm([0, 0, 50], [1, 2, 3]))
        self.assertTrue(np.isnan(rpm.sample_rpm(bad, [0, 20])).all())

    def test_rpm_is_aligned_by_each_lap_clock_not_sample_index(self):
        gps, lap = fixture()
        arrays, info = rpm.extract_rpm(log_with_rpm(np.arange(25, 2025, 50), np.arange(40) * 100 + 1000))
        s = summary([lap]); s['rpm'] = info
        payload = c.build_payload(s, gps, arrays)
        prepared = payload['laps'][0]
        # Lap starts at 50 ms, previous RPM sample is 25 ms, not GPS index 0.
        self.assertEqual(prepared['rpm'][0], 1000)
        self.assertEqual(prepared['rpm'][-1], 4800)
        self.assertEqual(prepared['rpm_coverage'], 1)
        before = copy.deepcopy(prepared)
        arrays['valid_for_analysis'][10] = False
        with_gap = c.build_payload(s, gps, arrays)['laps'][0]
        self.assertIn(None, with_gap['rpm'])
        self.assertTrue(with_gap['eligible'])
        for key in ('length_m', 'time_ms', 'speed_kmh', 'latitude_deg', 'longitude_deg'):
            self.assertEqual(with_gap[key], before[key])
        self.assertNotIn('rpm', c.build_payload(summary([lap]), gps)['laps'][0])
        json.loads(c.safe_json(c.build_payload(s, gps, arrays)))  # gaps encode as null, never NaN

    def test_real_mychron5_export_matches_original_and_has_five_full_laps(self):
        files = list((t.ROOT / 'runs').glob('imported-a_1252-*/downloads/a_1252.xrz'))
        if not files:
            self.skipTest('Private user recording not bundled')
        with tempfile.TemporaryDirectory() as directory:
            log, _ = t.read_log(files[0], Path(directory))
        arrays, info = rpm.extract_rpm(log)
        self.assertEqual(info['samples'], 8650)
        self.assertEqual(info['nominal_hz'], 20)
        self.assertEqual(info['max_rpm'], 12738)
        self.assertEqual(info['rejected_samples'], 0)
        gps = t.extract_gps(log)
        gps['quality_flags'] = t.quality_flags(gps)
        gps['valid_for_analysis'] = gps['quality_flags'] == 0
        laps, best, _ = t.laps_and_validation(log.laps, {})
        self.assertEqual(sum(l['type'] == 'full' for l in laps), 5)
        self.assertEqual(best['duration_ms'], 60564)
        payload = c.build_payload({**summary(laps), 'rpm': info}, gps, arrays)
        eligible = [l for l in payload['laps'] if l['eligible']]
        self.assertEqual(len(eligible), 5)
        for l in eligible:
            self.assertEqual(l['rpm_coverage'], 1)
            indexes = np.searchsorted(arrays['time_ms'], np.array(l['time_ms']) + l['start_ms'], side='right') - 1
            np.testing.assert_array_equal(l['rpm'], arrays['rpm'][indexes])
        exported = t.ROOT / 'analysis/a_1252-e3052854d4/rpm.parquet'
        if exported.exists():
            saved = pq.read_table(exported).to_pydict()
            np.testing.assert_array_equal(saved['time_ms'], arrays['time_ms'])
            np.testing.assert_array_equal(saved['rpm'], arrays['rpm'])


if __name__ == '__main__': unittest.main()
