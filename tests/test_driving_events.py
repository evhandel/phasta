# SPDX-License-Identifier: GPL-3.0-or-later
"""Маркеры торможения в Python совпадают с просмотрщиком (web/comparison.js)."""
import json
from pathlib import Path
import shutil
import subprocess
import unittest

from app_core.driving_events import driving_events

ROOT = Path(__file__).resolve().parents[1]
LAPS = ROOT / 'demo' / 'prepared' / 'laps'

NODE_SCRIPT = r'''
const viewer=require(process.argv[1]);
const laps=JSON.parse(require('fs').readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(laps.map(lap=>viewer.drivingEvents(viewer.estimateAcceleration(lap)).map(e=>[e.kind,e.index]))));
'''


class DrivingEventsTests(unittest.TestCase):
    def laps(self):
        files = sorted(LAPS.glob('*.json'), key=lambda path: int(path.stem))
        self.assertGreater(len(files), 5)
        # У неполных (out/in) кругов отсчётов нет — как и в просмотрщике, они не участвуют.
        return [lap for lap in (json.loads(path.read_text()) for path in files) if 'time_ms' in lap]

    @unittest.skipUnless(shutil.which('node'), 'нужен node для сверки с просмотрщиком')
    def test_python_events_match_viewer_on_demo_laps(self):
        laps = self.laps()
        # Пропуск GPS внутри круга: правила разрыва зон тоже должны совпадать.
        gap = dict(laps[5])
        gap['speed_kmh'] = list(gap['speed_kmh'])
        for i in range(300, 312):
            gap['speed_kmh'][i] = None
        laps.append(gap)
        payload = [{key: lap[key] for key in ('id', 'time_ms', 'speed_kmh', 'latitude_deg', 'longitude_deg')} for lap in laps]
        result = subprocess.run(['node', '-e', NODE_SCRIPT, str(ROOT / 'web' / 'comparison.js')],
                                input=json.dumps(payload), capture_output=True, text=True, check=True)
        expected = json.loads(result.stdout)
        actual = [[[event['kind'], event['index']] for event in driving_events(lap)] for lap in payload]
        self.assertEqual(actual, expected)
        self.assertTrue(any(kind == 'braking' for lap in actual for kind, _ in lap))

    def test_no_events_without_valid_speed(self):
        lap = self.laps()[3]
        empty = {**lap, 'speed_kmh': [None] * len(lap['speed_kmh'])}
        self.assertEqual(driving_events(empty), [])


if __name__ == '__main__':
    unittest.main()
