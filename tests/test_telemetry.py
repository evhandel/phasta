"""Adapter validation. Run with .venv/bin/python; downloader stays stdlib-only."""
import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

try:
    import numpy as np
    import pyarrow as pa
    from libxrk import LogFile
    import telemetry as t
except ImportError as exc:
    raise unittest.SkipTest("Telemetry dependencies require .venv/bin/python") from exc


def gps_table(name, unit, times, values):
    schema = pa.schema([pa.field("timecodes", pa.int64()),
                        pa.field(name, pa.float64(), metadata={b"units": unit.encode()})])
    return pa.table({"timecodes": times, name: values}, schema=schema)


class AdapterTests(unittest.TestCase):
    def test_parser_byte_progress_is_forwarded(self):
        values = []
        def parser(path, progress=None):
            for done in (8, 16, 24):
                progress(done, 32)
            return 'log'
        with tempfile.TemporaryDirectory() as directory, patch.object(t, 'aim_xrk', side_effect=parser):
            log, _ = t.read_log(Path('recording.xrk'), Path(directory), on_progress=values.append)
        self.assertEqual(log, 'log')
        self.assertEqual(values, sorted(values))
        self.assertGreater(len(set(values)), 4)
        self.assertEqual(values[-1], 1)

    def test_speed_units_and_exact_time_alignment(self):
        channels = {
            "GPS Latitude": gps_table("GPS Latitude", "deg", [0, 40], [41, 41]),
            "GPS Longitude": gps_table("GPS Longitude", "deg", [0, 40], [44, 44]),
            "GPS Speed": gps_table("GPS Speed", "m/s", [0, 40], [10, 20]),
        }
        log = LogFile(channels, pa.table({}), {}, "test")
        result = t.extract_gps(log)
        np.testing.assert_array_equal(result["speed_kmh"], [36, 72])
        channels["GPS Speed"] = gps_table("GPS Speed", "km/h", [0, 40], [36, 72])
        with self.assertRaisesRegex(ValueError, "единицы"):
            t.extract_gps(log)
        channels["GPS Speed"] = gps_table("GPS Speed", "m/s", [1, 41], [10, 20])
        with self.assertRaisesRegex(ValueError, "сетка"):
            t.extract_gps(log)

    def test_bad_gps_record_is_flagged_without_mutating_source(self):
        gps = {"time_ms": np.array([0, 40, 40, 120]),
               "latitude_deg": np.array([41.566, 41.566, 12.255, 41.566]),
               "longitude_deg": np.array([44.95, 44.95, 0, 44.95]),
               "speed_m_s": np.array([5, 5, np.nan, 6]),
               "fix_type": np.array([3, 3, 8, 3])}
        snapshot = {k: v.copy() for k, v in gps.items()}
        flags = t.quality_flags(gps)
        np.testing.assert_array_equal(flags, [0, 0, 1 | 4 | 8 | 16, 0])
        for name in gps:
            np.testing.assert_array_equal(gps[name], snapshot[name])

    def test_best_full_lap_excludes_faster_partial_and_matches_device_number(self):
        table = pa.table({"num": [0, 1, 2, 3], "start_time": [0, 5000, 80000, 154000],
                          "end_time": [5000, 80000, 154000, 160000],
                          "lap_type": ["out", "full", "full", "in"]})
        laps, best, checks = t.laps_and_validation(table, {"nlap": "4", "best": "74000", "nbest": "3"})
        self.assertEqual(best["lap"], 3)
        self.assertEqual(best["duration_ms"], 74000)
        self.assertTrue(all(checks.values()))
        _, _, checks = t.laps_and_validation(table, {"nlap": "5", "best": "73000", "nbest": "2"})
        self.assertFalse(any(checks.values()))
        assigned = t.assign_laps(np.array([-1, 0, 4999, 5000, 80000, 159999, 160000]), laps)
        np.testing.assert_array_equal(assigned, [-1, 1, 1, 2, 3, 4, -1])

    def test_overlapping_laps_rejected(self):
        table = pa.table({"num": [0, 1], "start_time": [0, 40], "end_time": [100, 200],
                          "lap_type": ["out", "full"]})
        with self.assertRaisesRegex(ValueError, "перекрывающиеся"):
            t.laps_and_validation(table, {})

    def test_manifest_integrity_and_xrk_derivative(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory)
            source = run / "downloads" / "a_1.xrk"
            (run / "a_1.xrz.json").write_text(json.dumps({"original": {"sha256": "raw"},
                                                         "xrk": {"sha256": "inflated"}}))
            self.assertTrue(t.load_manifest(source, "inflated"))
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                t.load_manifest(source, "changed")


class CapturedSessionTests(unittest.TestCase):
    @unittest.skipUnless((t.ROOT / "runs/20261027T172251.449685Z/downloads/a_0252.xrz").exists(),
                         "Private device recordings are not bundled with source")
    def test_all_seven_real_sessions_against_device_listing(self):
        expected = {"a_0252.xrz": (9, 74827, 3), "a_0251.xrz": (5, 74736, 3),
                    "a_0250.xrz": (36, 73464, 34), "a_0249.xrz": (24, 74233, 4),
                    "a_0248.xrz": (37, 73521, 22), "a_0201.hrz": (17, 37305, 8),
                    "a_0200.hrz": (19, 37061, 15)}
        paths = {p.name: p for p in t.find_downloads()}
        with tempfile.TemporaryDirectory() as directory:
            for name, (count, duration, number) in expected.items():
                with self.subTest(file=name):
                    progress = []
                    log, _ = t.read_log(paths[name], Path(directory), on_progress=progress.append)
                    self.assertEqual(progress, sorted(progress))
                    self.assertEqual(progress[-1], 1)
                    gps = t.extract_gps(log)
                    flags = t.quality_flags(gps)
                    laps, best, checks = t.laps_and_validation(log.laps, {
                        "nlap": str(count), "best": str(duration), "nbest": str(number)})
                    self.assertTrue(all(checks.values()))
                    self.assertEqual(len(laps), count)
                    self.assertEqual(best["duration_ms"], duration)
                    self.assertEqual(np.median(np.diff(gps["time_ms"])), 40)
                    self.assertEqual(np.count_nonzero(flags), 1 if name == "a_0201.hrz" else 0)
                    self.assertTrue(all(key not in gps for key in ("RPM", "Temp TC 1", "Logger Temperature")))
                    if name == "a_0201.hrz":
                        self.assertEqual(int(gps["time_ms"][112]), 4675)
                        self.assertTrue(int(flags[112]) & 1)


if __name__ == "__main__":
    unittest.main()
