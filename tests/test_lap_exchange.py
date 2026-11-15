"""Wire format checks and, when available, parity checks on local analysis files."""
import gzip
import json
from pathlib import Path
import subprocess
import unittest
from uuid import UUID

from app_core.lap_exchange import decode_lap, encode_lap, external_session, MAX_JSON_BYTES, POINTS


PUBLICATION = UUID("9a643e23-749a-4925-a82d-9d52fd7b20dc")
ROOT = Path(__file__).resolve().parents[1]


def sample():
    return {"lap": 2, "type": "full", "eligible": True, "duration_ms": 10000, "length_m": 100,
            "time_ms": [10 * n for n in range(POINTS)], "speed_kmh": [36] * POINTS,
            "latitude_deg": [41] * POINTS, "longitude_deg": [44 + n * 1e-6 for n in range(POINTS)],
            "source_name": "private.xrk", "vehicle": "private"}


class PackageTests(unittest.TestCase):
    def test_public_projection_and_rpm_gaps(self):
        lap = sample()
        lap["rpm"] = [2500, None] + [0] * (POINTS - 2)
        blob = encode_lap(lap)
        self.assertEqual(blob, encode_lap(dict(reversed(lap.items()))))
        public = decode_lap(blob)
        self.assertEqual(set(public), {"version", "lap", "duration_ms", "length_m", "time_ms",
                                       "speed_kmh", "latitude_deg", "longitude_deg", "rpm"})
        self.assertEqual(public["rpm"], lap["rpm"])
        session = external_session(blob, PUBLICATION, "Second driver")
        self.assertEqual(session["source_name"], "Second driver")
        self.assertEqual(session["laps"][0]["rpm_coverage"], (POINTS - 1) / POINTS)
        self.assertNotIn("rpm", decode_lap(encode_lap(sample())))
        for field, value in (("eligible", False), ("type", "out")):
            with self.assertRaises(ValueError):
                encode_lap({**lap, field: value})

    def test_invalid_envelopes(self):
        blob = encode_lap(sample())
        raw = gzip.decompress(blob)
        invalid = [blob[:-1], blob + blob, blob + b"more", gzip.compress(b" " * (MAX_JSON_BYTES + 1)),
                   gzip.compress(raw.replace(b'"version":1', b'"version":2,"version":1')),
                   gzip.compress(raw.replace(b'"version":1', b'"version":1,"note":"unexpected"'))]
        for index, value in enumerate(invalid):
            with self.subTest(index=index), self.assertRaises(ValueError):
                decode_lap(value)

    def test_numbers_shape_and_clocks(self):
        lap = sample()
        for key, value in [("lap", True), ("version", 2), ("duration_ms", -1), ("length_m", 0),
                           ("time_ms", [0] * POINTS), ("time_ms", lap["time_ms"][:-1] + [10001]),
                           ("latitude_deg", [91] * POINTS), ("longitude_deg", [None] * POINTS),
                           ("rpm", [float("nan")] * POINTS), ("speed_kmh", [-1] * POINTS),
                           ("rpm", []), ("speed_kmh", [float("inf")] * POINTS)]:
            raw = {**decode_lap(encode_lap(lap)), key: value}
            with self.subTest(field=key), self.assertRaises(ValueError):
                decode_lap(gzip.compress(json.dumps(raw).encode()))


class LocalRecordingTests(unittest.TestCase):
    def test_viewer_parity_on_local_rpm_and_gps_only_recordings(self):
        folders = [ROOT / "analysis" / name for name in ("a_1252-e3052854d4", "a_0249-a875d02085")]
        if not all((folder / "summary.json").exists() for folder in folders):
            self.skipTest("Local acceptance recordings unavailable")
        try:
            import pyarrow.parquet as pq
            from comparison import build_payload
        except ImportError:
            self.skipTest("Telemetry runtime unavailable")

        def table(path):
            t = pq.read_table(path)
            return {field: t[field].to_numpy() for field in t.column_names}

        for folder in folders:
            with self.subTest(recording=folder.name):
                summary = json.loads((folder / "summary.json").read_text())
                rpm = table(folder / "rpm.parquet") if (folder / "rpm.parquet").exists() else None
                payload = build_payload(summary, table(folder / "gps.parquet"), rpm)
                best, other = (next(lap for lap in payload["laps"] if lap["lap"] == n) for n in payload["defaults"])
                shared = external_session(encode_lap(best), PUBLICATION, "Community")["laps"][0]
                self.assertEqual(shared["time"], best["time"])
                for key in ("duration_ms", "length_m", "latitude_deg", "longitude_deg", "speed_kmh", "time_ms", "rpm"):
                    self.assertEqual(shared.get(key), best.get(key), key)
                self.assertEqual("rpm" in shared, rpm is not None)
                subprocess.run(["node", "-e", """
                  const assert = require('node:assert/strict');
                  const c = require('./web/comparison.js');
                  const [a,b,shared] = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
                  const local = c.spatialAlignment(a,b), imported = c.spatialAlignment(a,shared);
                  assert.equal(imported.eligible, true);
                  let valid = 0;
                  for (const mode of ['analysis','ghost']) {
                    for (let n=0; n<1001; n++) {
                      const expected = c.comparisonDelta(a,b,local,mode,n/1000);
                      const actual = c.comparisonDelta(a,shared,imported,mode,n/1000);
                      assert.equal(actual,expected);
                      if (expected !== null) valid++;
                    }
                  }
                  assert.ok(valid > 1000);
                """], cwd=ROOT, input=json.dumps([other, best, shared]), text=True, check=True)
