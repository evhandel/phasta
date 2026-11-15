"""Private parser/device subprocess; never serves HTTP or starts a window."""
import json
import os
from pathlib import Path
import sys
import threading
import time

from app_core.library import ARRAYS, write_json
from app_core.paths import Paths


def main():
    request = json.loads(sys.stdin.readline())
    parent = os.getppid()
    def watch_parent():
        while True:
            time.sleep(1)
            if os.getppid() != parent:
                os._exit(2)
    threading.Thread(target=watch_parent, daemon=True).start()
    stage = Path(request['stage'])
    Paths(request['data_dir'])
    try:
        if request['kind'] == 'analyze':
            from telemetry import analyze
            import pyarrow.parquet as pq
            from comparison import build_payload
            output, summary = analyze(Path(request['source']), stage / 'analysis', manifest=request.get('manifest', {}))
            table = pq.read_table(output / 'gps.parquet')
            gps = {key: table[key].to_numpy() for key in table.column_names}
            rpm = None
            if (output / 'rpm.parquet').exists():
                table = pq.read_table(output / 'rpm.parquet')
                rpm = {key: table[key].to_numpy() for key in table.column_names}
            payload = build_payload(summary, gps, rpm)
            (output / 'laps').mkdir()
            metadata = {**payload, 'laps': []}
            for lap in payload['laps']:
                lap = {**lap, 'session_id': payload['session_id'], 'id': payload['session_id'] + ':' + str(lap['lap'])}
                write_json(output / 'laps' / (str(lap['lap']) + '.json'), lap)
                metadata['laps'].append({key: value for key, value in lap.items() if key not in ARRAYS or not isinstance(value, list)})
            write_json(output / 'viewer-metadata.json', metadata)
            result = {'output': str(output), 'summary': summary}
        else:
            from app_core.device_service import execute
            result = execute(request)
        write_json(stage / 'result.json', result)
        return 0
    except Exception as exc:
        write_json(stage / 'result.json', {'error': type(exc).__name__ + ': ' + str(exc)})
        return 1
