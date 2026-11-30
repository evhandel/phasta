"""Automatic external temperatures, independent clocks and missing sensors."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pyarrow as pa
from libxrk import LogFile, ChannelMetadata

import comparison as c
import telemetry as t
from temperatures import extract_temperatures, sample_temperature, load_temperatures, lap_temperature_ranges
from app_core.viewer_settings import valid_chart_layout
from test_rpm import analysis_log
from test_comparison import fixture, summary


def channel(name, times, values, units='C', function='Temperature'):
    field = pa.field(name, pa.float64(), metadata=ChannelMetadata(units=units, function=function).to_field_metadata())
    return pa.table({'timecodes': times, name: values}, schema=pa.schema([pa.field('timecodes', pa.int64()), field]))


def log_with(table):
    return LogFile({table.column_names[1]: table}, pa.table({}), {}, 'test')


class TemperatureTests(unittest.TestCase):
    def test_automatic_export_without_opt_in_and_cleanup_on_reanalysis(self):
        log = analysis_log(None)
        log.channels['Water Temp'] = channel('Water Temp', np.arange(25, 2025, 50), np.arange(40) + 20, function='Water Temperature')
        log.channels['EGT'] = channel('EGT', np.arange(0, 2100, 100), np.arange(21) + 500, function='Exhaust Temperature')
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'test.xrk'; source.write_bytes(b'test')
            with patch.object(t, 'read_log', return_value=(log, [])):
                folder, result = t.analyze(source, Path(directory), include_rpm=False, manifest={'sensors': {'rpm': False}})
            arrays = load_temperatures(folder, result)
            self.assertEqual(len(arrays), 2)
            self.assertTrue(all(info['available'] for info in result['temperatures'].values()))
            self.assertTrue(all(row['exported'] for row in result['channels'] if row['name'] in ('Water Temp', 'EGT')))
            gps, _ = fixture()
            payload = c.build_payload(result, gps, temperatures=arrays)
            self.assertEqual(len(payload['laps'][0]['temperatures']), 2)
            water = next(key for key, info in result['temperatures'].items() if info['source_name'] == 'Water Temp')
            self.assertEqual(payload['laps'][0]['temperatures'][water][0], 20)
            self.assertEqual(payload['laps'][0]['temperatures'][water][-1], 58)
            self.assertEqual(payload['laps'][0]['temperature_coverage'][water], 1)
            self.assertIn(water, c.location_payload([payload], payload['session_id'])['sessions'][0]['temperatures'])
            self.assertIn('temperature_', (folder / 'compare.html').read_text())
            json.loads(c.safe_json(payload))
            with patch.object(t, 'read_log', return_value=(analysis_log(None), [])):
                _, result = t.analyze(source, Path(directory), manifest={})
            self.assertEqual(result['temperatures'], {})
            self.assertEqual(list(folder.glob('temperature_*.parquet')), [])

    def test_metadata_detects_renamed_exhaust_and_ignores_logger_sensor(self):
        log = log_with(channel('Custom probe', [0, 50], [500, 520], function='Exhaust Temperature'))
        log.channels['Logger Temperature'] = channel('Logger Temperature', [0, 50], [20, 21], function='Device Temperature')
        arrays, info = extract_temperatures(log)
        self.assertEqual(len(arrays), 1)
        self.assertEqual(next(iter(info.values()))['function'], 'Exhaust Temperature')

    def test_empty_nonfinite_unknown_units_and_nonmonotone_do_not_make_zero_curves(self):
        for times, values, unit in [([], [], 'C'), ([0, 50], [np.inf, np.inf], 'C'),
                                   ([0, 50], [np.nan, -300], 'C'), ([0, 50], [20, 30], 'V'),
                                   ([0, 0], [20, 30], 'C'), ([50, 0], [20, 30], 'C')]:
            with self.subTest(values=values, units=unit):
                arrays, info = extract_temperatures(log_with(channel('Temp TC 1', times, values, unit)))
                self.assertEqual(arrays, {})
                self.assertFalse(next(iter(info.values()))['available'])

    def test_celsius_conversion_and_legitimate_negative_or_constant_temperature(self):
        for unit, values, expected in [('C', [-10, 0], [-10, 0]), ('C', [0, 0], [0, 0]),
                                       ('F', [32, 212], [0, 100]), ('K', [273.15, 373.15], [0, 100])]:
            arrays, _ = extract_temperatures(log_with(channel('Water Temp', [0, 50], values, unit)))
            np.testing.assert_allclose(next(iter(arrays.values()))['temperature_c'], expected)

    def test_native_clock_gaps_bad_samples_and_no_extrapolation(self):
        arrays, info = extract_temperatures(log_with(channel('Temp TC 1', [0, 50, 100, 500, 550, 600], [-10, np.inf, 20, 30, 40, 50])))
        key = next(iter(arrays)); signal = arrays[key]
        values = sample_temperature(signal, [-1, 0, 25, 50, 75, 100, 250, 500, 550, 575, 600, 601], info[key]['gap_threshold_ms'])
        np.testing.assert_array_equal(values, [np.nan, -10, np.nan, np.nan, np.nan, np.nan, np.nan, np.nan, 40, 40, 50, np.nan])
        self.assertTrue(np.isnan(sample_temperature(signal, [0, 550], 200)[1]))

    def test_sensor_gap_keeps_gps_eligible_and_all_missing_lap_omits_channel(self):
        gps, lap = fixture(); s = summary([lap]); baseline = c.build_payload(s, gps)['laps'][0]
        arrays, info = extract_temperatures(log_with(channel('Water Temp', np.arange(25, 2025, 50), np.arange(40) + 20)))
        s['temperatures'] = info; key = next(iter(arrays))
        arrays[key]['valid_for_analysis'][10] = False
        result = c.build_payload(s, gps, temperatures=arrays)['laps'][0]
        self.assertIn(None, result['temperatures'][key])
        for field in baseline:
            self.assertEqual(result[field], baseline[field])
        arrays[key]['time_ms'] += 10000
        self.assertNotIn('temperatures', c.build_payload(s, gps, temperatures=arrays)['laps'][0])
        self.assertEqual(c.build_payload(summary([lap]), gps)['temperatures'], {})

    def test_lap_extrema_use_native_samples_and_official_boundaries(self):
        arrays, _ = extract_temperatures(log_with(channel('Water Temp', [0, 25, 50, 75, 100, 125], [20, 99, np.inf, 30, 500, 600])))
        key = next(iter(arrays))
        self.assertEqual(lap_temperature_ranges(arrays, {'start_ms': 25, 'end_ms': 100})[key],
                         {'min_c': 30, 'max_c': 99, 'samples': 2})
        self.assertEqual(lap_temperature_ranges(arrays, {'start_ms': 100, 'end_ms': 150})[key],
                         {'min_c': 500, 'max_c': 600, 'samples': 2})
        self.assertEqual(lap_temperature_ranges(arrays, {'start_ms': 50, 'end_ms': 75}), {})

    def test_temperature_chart_settings_validate_and_preserve_old_layouts(self):
        self.assertTrue(valid_chart_layout([{'id': 'speed', 'visible': True}, {'id': 'temperature_' + 'a' * 16, 'visible': False, 'height': 180}]))
        self.assertFalse(valid_chart_layout([{'id': 'temperature_<script>', 'visible': True}]))
        self.assertFalse(valid_chart_layout([{'id': [], 'visible': True}]))
