"""Boundary/integral regressions; real recordings are optional private fixtures."""
import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

try:
    import numpy as np
    import comparison as c
except ImportError as exc:
    raise unittest.SkipTest("Requires telemetry virtualenv") from exc


def fixture():
    times = np.arange(0, 2100, 100, dtype=float)
    gps = {"time_ms": times, "speed_m_s": np.full(len(times), 10.),
           "latitude_deg": np.full(len(times), 44.), "longitude_deg": 12 + times * 1e-8,
           "quality_flags": np.zeros(len(times), dtype=int), "valid_for_analysis": np.ones(len(times), dtype=bool)}
    lap = {"lap": 1, "type": "full", "start_ms": 50, "end_ms": 1950,
           "duration_ms": 1900, "time": "0:01.900"}
    return gps, lap


def summary(laps):
    full = [l for l in laps if l["type"] == "full"]
    return {"track": "Test", "date": "today", "source_name": "test.hrz", "laps": laps,
            "quality": {"gap_threshold_ms": 200}, "full_lap_count": len(full),
            "best_full_lap": min(full, key=lambda l: l["duration_ms"]) if full else None}


class PreparationTests(unittest.TestCase):
    def test_progress_counts_ineligible_laps_and_preserves_payload(self):
        gps, lap = fixture()
        partial = {**lap, 'lap': 2, 'type': 'in'}
        recording = summary([lap, partial])
        values = []
        result = c.build_payload(recording, gps, on_progress=values.append)
        self.assertEqual(result, c.build_payload(recording, gps))
        self.assertFalse(result['laps'][1]['eligible'])
        self.assertEqual(values, [.4, .8, .9, 1])

    def test_boundary_interpolation_integral_and_exact_duration(self):
        gps, lap = fixture()
        result = c.prepare_lap(gps, lap)
        self.assertEqual(result["length_m"], 19.)
        self.assertEqual(result["time_ms"][0], 0)
        self.assertEqual(result["time_ms"][-1], 1900)
        np.testing.assert_allclose(result["time_ms"], np.linspace(0, 1900, 1001))
        np.testing.assert_allclose(result["speed_kmh"], 36)
        self.assertEqual(result["boundary_interpolated"], [True, True])
        lap.update(start_ms=0, end_ms=2000, duration_ms=2000)
        self.assertEqual(c.prepare_lap(gps, lap)["boundary_interpolated"], [False, False])

    def test_boundary_speed_interpolation_before_trapezoid(self):
        gps, lap = fixture()
        gps["speed_m_s"] = 10 + gps["time_ms"] / 1000
        result = c.prepare_lap(gps, lap)
        self.assertAlmostEqual(result["length_m"], 10 * 1.9 + (1.95 ** 2 - .05 ** 2) / 2)
        self.assertAlmostEqual(result["speed_kmh"][0], 10.05 * 3.6)

    def test_no_extrapolation_or_skipping_bad_boundary_neighbour(self):
        for change in ["missing_start", "missing_end", "bad_neighbour", "duplicate", "gap", "nan", "negative", "stopped", "all_zero", "invalid_boolean"]:
            gps, lap = fixture()
            if change == "missing_start": lap.update(start_ms=-10, duration_ms=1960)
            if change == "missing_end": lap.update(end_ms=2010, duration_ms=1960)
            if change == "bad_neighbour": gps["quality_flags"][0] = 1
            if change == "duplicate": gps["time_ms"][10] = gps["time_ms"][9]
            if change == "gap": gps["time_ms"][10:] += 150
            if change == "nan": gps["latitude_deg"][10] = np.nan
            if change == "negative": gps["speed_m_s"][10] = -1
            if change == "stopped": gps["speed_m_s"][10:12] = 0
            if change == "all_zero": gps["speed_m_s"][:] = 0
            if change == "invalid_boolean": gps["valid_for_analysis"][10] = False
            with self.subTest(change=change), self.assertRaises(ValueError):
                c.prepare_lap(gps, lap)

    def test_reject_partial_duration_mismatch_and_ambiguous_boundary(self):
        gps, lap = fixture()
        with self.assertRaises(ValueError): c.prepare_lap(gps, {**lap, "type": "out"})
        with self.assertRaises(ValueError): c.prepare_lap(gps, {**lap, "duration_ms": 1800})
        gps["time_ms"][1] = 0
        with self.assertRaises(ValueError): c.prepare_lap(gps, {**lap, "start_ms": 0, "duration_ms": 1950})

    def test_bad_point_outside_lap_does_not_invalidate_later_lap(self):
        gps, lap = fixture()
        gps["time_ms"][1] = 0
        gps["quality_flags"][1] = 8
        lap.update(start_ms=500, duration_ms=1450)
        self.assertTrue(c.prepare_lap(gps, lap)["eligible"])

    def test_defaults_partial_exclusion_and_empty_state(self):
        gps, lap = fixture()
        partial = {**lap, "lap": 2, "type": "out", "duration_ms": 100}
        payload = c.build_payload(summary([lap, partial]), gps)
        self.assertEqual(payload["defaults"], [1, 1])
        self.assertEqual(payload["eligible_count"], 1)
        self.assertIn("один", payload["warning"])
        payload = c.build_payload(summary([partial]), gps)
        self.assertEqual(payload["defaults"], [None, None])
        gps["quality_flags"][0] = 1
        second = {**lap, "lap": 3, "start_ms": 500, "end_ms": 2000, "duration_ms": 1500}
        s = summary([lap, second]); s["best_full_lap"] = lap
        payload = c.build_payload(s, gps)
        self.assertEqual(payload["defaults"], [3, 3])
        self.assertIn("№1", payload["warning"])

    def test_pair_quality_and_no_mutation(self):
        gps, lap = fixture(); snapshot = {k: v.copy() for k, v in gps.items()}
        a = c.prepare_lap(gps, lap)
        self.assertTrue(c.pair_metrics(a, a)["eligible"])
        b = copy.deepcopy(a); b["length_m"] += 21
        self.assertFalse(c.pair_metrics(a, b)["eligible"])
        b = copy.deepcopy(a); b["latitude_deg"] = [v + .01 for v in b["latitude_deg"]]
        self.assertFalse(c.pair_metrics(a, b)["eligible"])
        for key in gps: np.testing.assert_array_equal(gps[key], snapshot[key])

    def test_html_embedded_data_is_safe_and_no_external_dependencies(self):
        gps, lap = fixture(); s = summary([lap])
        s["track"] = '</script><img src=x onerror=alert(1)>&@@JS@@'
        with tempfile.TemporaryDirectory() as tmp:
            c.write_comparison(s, gps, Path(tmp))
            text = (Path(tmp) / "compare.html").read_text()
        payload = text.split('<script id="comparison-data" type="application/json">')[1].split('</script>')[0]
        self.assertNotIn("<", payload)
        self.assertEqual(json.loads(payload)["track"], s["track"])
        self.assertNotIn('<script src=', text)
        self.assertNotIn('<link ', text)
        self.assertNotIn('fetch("http', text)
        self.assertIn('connect-src https://ibasemaps-api.arcgis.com', text)
        self.assertIn('ArcGIS Satellite', text)
        self.assertNotIn('Google Satellite', text)
        self.assertNotIn('tile.openstreetmap.org', text)
        self.assertIn('id="mapTiles"', text)
        self.assertNotIn('value="map"', text)
        self.assertNotIn('tiles.maps.eox.at', text)
        self.assertNotIn('api.mapbox.com', text)
        self.assertIn('id="map-config"', text)
        self.assertIn(c.METHOD, text)

    def test_location_grouping_identity_and_defaults(self):
        gps, lap = fixture()
        a = c.build_payload({**summary([lap]), "sha256": "one"}, gps)
        b = c.build_payload({**summary([lap]), "sha256": "two"}, gps)
        far = copy.deepcopy(b); far["session_id"] = "far"
        far["laps"][0]["latitude_deg"] = [x + .1 for x in far["laps"][0]["latitude_deg"]]
        unknown = copy.deepcopy(b); unknown["session_id"] = "unknown"; unknown["laps"][0]["eligible"] = False
        groups = c.group_locations([a, b, far, unknown])
        self.assertEqual([len(g) for g in groups], [2, 1, 1])
        result = c.location_payload(groups[0], "one")
        self.assertEqual(result["defaults"], ["one:1", "two:1"])
        self.assertEqual([l["id"] for l in result["laps"]], ["one:1", "two:1"])
        self.assertNotIn("id", a["laps"][0])
        self.assertEqual(result["eligible_count"], 2)
        b["laps"][0]["length_m"] += 21
        self.assertEqual(c.location_payload([a, b], "one")["defaults"], ["one:1", "one:1"])
        unknown["laps"][0]["reason"] = "Invalid"
        self.assertEqual(c.location_payload([unknown], "unknown")["defaults"], [None, None])

    def test_export_preserves_session_attributes_recording_sort_and_line_preferences(self):
        gps, lap = fixture()
        attrs = {"driver_name": "Alex", "vehicle_name": "Kart 4", "event_name": "Practice"}
        source = {**summary([lap]), "sha256": "one", "date": "14/11/2026",
                  "attributes": attrs, "configuration": "Long"}
        payload = c.build_payload(source, gps)
        self.assertEqual(payload["attributes"], attrs)
        self.assertEqual(payload["recording_sort_key"], "2026-11-14")
        location = c.location_payload([payload], "one")
        self.assertEqual(location["sessions"][0]["attributes"], attrs)
        self.assertEqual(location["sessions"][0]["configuration"], "Long")
        colors = ["#112233", "#445566", "#778899", "#aabbcc"]
        text = c.render_payload(location, display_settings={"trajectory_colors": colors, "trajectory_width": 1.5})
        settings = json.loads(text.split('<script id="comparison-data" type="application/json">')[1].split('</script>')[0])["display_settings"]
        self.assertEqual(settings["trajectory_colors"], colors)
        self.assertEqual(settings["trajectory_width"], 1.5)
        legacy = ["#71d083", "#f07474", "#6ca8ff", "#aabbcc"]
        text = c.render_payload(location, display_settings={"trajectory_colors": legacy})
        settings = json.loads(text.split('<script id="comparison-data" type="application/json">')[1].split('</script>')[0])["display_settings"]
        self.assertEqual(settings["trajectory_colors"], ["#71d083", "#6fa8ff", "#f0d267", "#aabbcc"])

    def test_cli_export_session_labels_include_decoded_pilot_and_source_metadata(self):
        gps, lap = fixture()
        source = {**summary([lap]), "sha256": "one", "metadata": {
            "Driver": "Tier1 Driver Example", "Vehicle": "Kart 42", "Session": "Final",
            "Log Date": "11/14/2026", "Log Time": "10:15:30"}}
        payload = c.build_payload(source, gps)
        self.assertEqual(payload["driver_display"], "Tier1 Driver Example")
        self.assertEqual(payload["vehicle_display"], "Kart 42")
        self.assertEqual(payload["event_display"], "Final")
        self.assertEqual(payload["recording_sort_key"], "2026-11-14T10:15:30")
        location = c.location_payload([payload], "one")
        self.assertEqual(location["sessions"][0]["driver_display"], "Tier1 Driver Example")
        self.assertIn("Tier1 Driver Example", c.render_payload(location))
        overridden = c.build_payload({**source, "attributes": {"driver_name": "Local Pilot", "vehicle_name": "Local Kart", "event_name": "Local Event"}}, gps)
        self.assertEqual([overridden[key] for key in ("driver_display", "vehicle_display", "event_display")], ["Local Pilot", "Local Kart", "Local Event"])

    def test_real_sessions_all_full_laps_and_all_pairs(self):
        import pyarrow.parquet as pq
        root = Path(__file__).resolve().parents[1] / "analysis"
        names = ["a_0200-54d41da031", "a_0201-0e289c8a4b", "a_0248-8b40b2f412", "a_0249-a875d02085",
                 "a_0250-cb54455af9", "a_0251-349b5f346d", "a_0252-26a98280c6"]
        folders = [root / name / "summary.json" for name in names]
        if not all(p.exists() for p in folders): self.skipTest("Private exports are not bundled")
        count = pairs = 0
        payloads = []
        for path in folders:
            s = json.loads(path.read_text())
            gps = {k: np.array(v) for k, v in pq.read_table(path.parent / "gps.parquet").to_pydict().items()}
            p = c.build_payload(s, gps)
            payloads.append(p)
            good = [l for l in p["laps"] if l["eligible"]]
            self.assertEqual(len(good), s["full_lap_count"])
            count += len(good)
            for i, a in enumerate(good):
                self.assertEqual(a["time_ms"][0], 0)
                self.assertEqual(a["time_ms"][-1], a["duration_ms"])
                for b in good[i + 1:]:
                    self.assertTrue(c.pair_metrics(a, b)["eligible"])
                    pairs += 1
        self.assertEqual(count, 133)
        self.assertEqual(pairs, 1652)
        groups = c.group_locations(payloads)
        self.assertEqual(sorted(len(g) for g in groups), [2, 5])
        self.assertEqual(sorted(sum(p["eligible_count"] for p in g) for g in groups), [32, 101])
        for group in groups:
            result = c.location_payload(group, group[0]["session_id"])
            self.assertEqual(len({l["id"] for l in result["laps"]}), len(result["laps"]))
            a, b = [next(l for l in result["laps"] if l["id"] == key) for key in result["defaults"]]
            self.assertNotEqual(a["session_id"], b["session_id"])
            self.assertTrue(c.pair_metrics(a, b)["eligible"])
            self.assertEqual(b["time_ms"][-1] - a["time_ms"][-1], b["duration_ms"] - a["duration_ms"])



if __name__ == "__main__": unittest.main()
