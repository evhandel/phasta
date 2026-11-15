"""Raw-source sector timing invariants, independent of the resampled viewer."""
import copy
import math
import unittest

try:
    import numpy as np
    from app_core import sectors as s
except ImportError as exc:
    raise unittest.SkipTest('Requires telemetry virtualenv') from exc


def fixture(count=601, duration=60000):
    angle = np.linspace(0, 2 * math.pi, count)
    xy = np.c_[100 * np.cos(angle) - 100, 100 * np.sin(angle)]
    gps = from_xy(xy, np.linspace(0, duration, count))
    lap = {'lap': 4, 'id': 'session:4', 'type': 'full', 'start_ms': 0,
           'end_ms': duration, 'duration_ms': duration}
    ref = s.build_reference(gps, lap, 200)
    version = {'id': 'version-1', 'reference': ref, 'gates': s.default_gates(ref), 'sector_names': ['S1', 'S2', 'S3']}
    return gps, lap, version


def from_xy(xy, times):
    xy = np.asarray(xy)
    return {'time_ms': np.asarray(times, dtype=float),
            'latitude_deg': 44 + np.degrees(xy[:, 1] / s.EARTH_RADIUS_M),
            'longitude_deg': 12 + np.degrees(xy[:, 0] / (s.EARTH_RADIUS_M * math.cos(math.radians(44)))),
            'valid_for_analysis': np.ones(len(xy), dtype=bool), 'quality_flags': np.zeros(len(xy), dtype=int)}


class SectorTimingTests(unittest.TestCase):
    def test_exact_vertex_once_and_official_sum(self):
        gps, lap, version = fixture()
        original = copy.deepcopy(gps)
        row = s.calculate_laps(gps, [lap], version, 200)[0]
        self.assertTrue(row['eligible'], row['reason'])
        self.assertEqual(row['sector_ms'], [20000, 20000, 20000])
        self.assertEqual(sum(row['sector_ms']), lap['duration_ms'])
        for key in gps:
            np.testing.assert_array_equal(gps[key], original[key])

    def test_interpolate_between_original_samples_round_moments_once(self):
        gps, lap, version = fixture(duration=60007)
        version['gates'][0]['position_m'] += .37
        version['gates'][1]['position_m'] += .91
        row = s.calculate_laps(gps, [lap], version, 200)[0]
        self.assertTrue(row['eligible'], row['reason'])
        self.assertEqual(sum(row['sector_ms']), 60007)
        self.assertEqual(row['crossing_ms'][0], 0)
        self.assertEqual(row['crossing_ms'][-1], 60007)
        self.assertTrue(all(isinstance(v, int) for v in row['sector_ms']))
        self.assertNotEqual(row['sector_ms'][0], row['sector_ms'][1])

    def test_bracketed_official_boundaries_no_extrapolation(self):
        gps, lap, _ = fixture()
        # A full revolution bracketed 50ms between original observations.
        times = np.arange(-50, 60100, 100)
        angle = times / 60000 * 2 * math.pi
        gps = from_xy(np.c_[100 * np.cos(angle) - 100, 100 * np.sin(angle)], times)
        ref = s.build_reference(gps, lap, 200)
        version = {'reference': ref, 'gates': s.default_gates(ref)}
        self.assertTrue(s.calculate_laps(gps, [lap], version, 200)[0]['eligible'])
        gps['valid_for_analysis'][0] = False
        self.assertEqual(s.calculate_laps(gps, [lap], version, 200)[0]['reason_code'], 'invalid_gps')
        gps['valid_for_analysis'][0] = True
        outside = {**lap, 'start_ms': -100, 'duration_ms': 60100}
        self.assertEqual(s.calculate_laps(gps, [outside], version, 200)[0]['reason_code'], 'missing_boundary')

    def test_reject_bad_data_anywhere_in_full_lap(self):
        for kind, code in [('flags', 'invalid_gps'), ('invalid', 'invalid_gps'), ('nan', 'invalid_gps'),
                           ('gap', 'gps_gap'), ('duplicate', 'gps_time'), ('jump', 'gps_jump')]:
            gps, lap, version = fixture()
            if kind == 'flags': gps['quality_flags'][100] = 4
            if kind == 'invalid': gps['valid_for_analysis'][100] = False
            if kind == 'nan': gps['latitude_deg'][100] = np.nan
            if kind == 'gap': gps = {k: np.delete(v, [100, 101]) for k, v in gps.items()}
            if kind == 'duplicate': gps['time_ms'][100] = gps['time_ms'][99]
            if kind == 'jump': gps['latitude_deg'][100] += .001
            with self.subTest(kind=kind):
                row = s.calculate_laps(gps, [lap], version, 200)[0]
                self.assertFalse(row['eligible'])
                self.assertEqual(row['reason_code'], code)
                self.assertEqual(row['sector_ms'], [])

    def test_malformed_samples_and_invalid_official_metadata_are_diagnostics(self):
        gps, lap, version = fixture()
        bad_gps = dict(gps, latitude_deg=['not a coordinate'] * len(gps['time_ms']))
        self.assertEqual(s.calculate_laps(bad_gps, [lap], version, 200)[0]['reason_code'], 'invalid_gps')
        invalid = {**lap, 'invalid': True}
        row = s.calculate_laps(gps, [invalid], version, 200)[0]
        self.assertEqual(row['reason_code'], 'invalid_boundaries')
        self.assertIsNone(s.summarize([row])['official_best_ms'])
        row = s.calculate_laps(gps, [{**lap, 'duration_ms': -1}], version, 200)[0]
        self.assertIsNone(s.summarize([row])['official_best_ms'])
        # Bad GPS does not erase the official timing of otherwise sound metadata.
        row = s.calculate_laps(bad_gps, [lap], version, 200)[0]
        self.assertEqual(s.summarize([row])['official_best_ms'], lap['duration_ms'])

    def test_reverse_shifted_start_different_geometry_partial(self):
        for kind, code in [('reverse', 'reverse_direction'), ('start', 'start_mismatch'),
                           ('route', 'geometry_mismatch'), ('partial', 'partial_lap')]:
            gps, lap, version = fixture()
            if kind == 'reverse':
                for key in ('latitude_deg', 'longitude_deg'): gps[key] = gps[key][::-1]
            if kind == 'start':
                for key in ('latitude_deg', 'longitude_deg'):
                    gps[key] = np.r_[np.roll(gps[key][:-1], 30), np.roll(gps[key][:-1], 30)[0]]
            if kind == 'route':
                gps['longitude_deg'] = 12 + (gps['longitude_deg'] - 12) * 1.5
            if kind == 'partial': lap['type'] = 'out'
            row = s.calculate_laps(gps, [lap], version, 200)[0]
            with self.subTest(kind=kind): self.assertEqual(row['reason_code'], code)

    def test_missing_narrow_gate_without_fabrication(self):
        gps, lap, version = fixture()
        for gate in version['gates']: gate['width_m'] = 4
        gps['longitude_deg'] += math.degrees(5 / (s.EARTH_RADIUS_M * math.cos(math.radians(44))))
        row = s.calculate_laps(gps, [lap], version, 200)[0]
        self.assertFalse(row['eligible'])
        self.assertEqual(row['reason_code'], 'missing_gate')

    def test_crossing_ambiguity_touch_and_neighbour_branch(self):
        gate = {'center': [0, 0], 'direction': [1, 0], 'position_m': 100, 'width_m': 10}
        def cross(x, progress):
            return s._crossing(np.arange(len(x)) * 100, np.c_[x, np.zeros(len(x))], np.asarray(progress), gate, 300)
        with self.assertRaisesRegex(s.SectorError, 'повторное'):
            cross([-1, 1, -1, 1], [99, 100, 101, 102])
        with self.assertRaisesRegex(s.SectorError, 'Нет пересечения'):
            cross([-1, 0, -1], [99, 100, 101])
        with self.assertRaisesRegex(s.SectorError, 'против'):
            cross([1, -1], [99, 101])
        with self.assertRaisesRegex(s.SectorError, 'Неоднозначное'):
            cross([-1, 0, 0, 1], [99, 100, 100, 101])
        # Same physical gate is crossed on an earlier loop; that is not S1.
        self.assertEqual(cross([-1, 1, -1, 1], [9, 11, 99, 101]), 250)
        self.assertEqual(cross([-1, 0, 1], [99, 100, 101]), 100)

    def test_layout_is_physical_and_validated(self):
        _, _, version = fixture()
        normalized = s.validate_layout(version)
        self.assertEqual(len(normalized['gates']), 2)
        self.assertAlmostEqual(np.linalg.norm(np.subtract(normalized['gates'][0]['a'], normalized['gates'][0]['b'])), 24)
        normalized['gates'][0]['a'] = [999, 999]
        self.assertNotEqual(s.validate_layout(normalized)['gates'][0]['a'], [999, 999])
        for change in ['spacing', 'width', 'angle', 'count', 'names', 'nan']:
            bad = copy.deepcopy(version)
            if change == 'spacing': bad['gates'][0]['position_m'] = 10
            if change == 'width': bad['gates'][0]['width_m'] = 1000
            if change == 'angle': bad['gates'][0]['angle_deg'] = 90
            if change == 'count': bad['gates'] = []
            if change == 'names': bad['sector_names'] = ['only one']
            if change == 'nan': bad['reference']['points'][10][0] = math.nan
            with self.subTest(change=change), self.assertRaises(ValueError): s.validate_layout(bad)
        for count in range(2, 7): self.assertEqual(len(s.default_gates(version['reference'], count)), count - 1)

    def test_minima_ties_exclusion_zero_one_and_official_best(self):
        rows = [{'lap_id': 'a', 'lap': 4, 'type': 'full', 'eligible': True, 'duration_ms': 600,
                 'sector_ms': [200, 200, 200]},
                {'lap_id': 'b', 'lap': 7, 'type': 'full', 'eligible': True, 'duration_ms': 601,
                 'sector_ms': [200, 199, 202]},
                {'lap_id': 'c', 'lap': 8, 'type': 'full', 'eligible': False, 'duration_ms': 590,
                 'sector_ms': [190, 190, 210]}]
        summary = s.summarize(rows)
        self.assertEqual(summary['theoretical_best_ms'], 599)
        self.assertEqual(summary['sources'][0]['lap_ids'], ['a', 'b'])
        self.assertEqual(summary['sources'][1]['laps'], [7])
        self.assertEqual(summary['official_best_ms'], 590)
        self.assertEqual(summary['best_lap_ms'], 600)
        single = s.summarize(rows, ['a'])
        self.assertEqual(single['theoretical_best_ms'], 601)
        self.assertEqual(single['gap_ms'], 0)
        self.assertEqual(single['active_count'], 1)
        empty = s.summarize(rows, ['a', 'b'])
        self.assertIsNone(empty['theoretical_best_ms'])
        self.assertEqual(empty['sources'], [])
        self.assertEqual(empty['eligible_count'], 2)


if __name__ == '__main__':
    unittest.main()
