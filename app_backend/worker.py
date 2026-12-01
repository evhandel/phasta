"""Private parser/device subprocess; never serves HTTP or starts a window."""
import json
import os
from pathlib import Path
import signal
import sys
import threading
import time

from app_core.analysis_progress import AnalysisProgress, matplotlib_cache_ready, start_flusher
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
    paths = Paths(request['data_dir'])
    stop_flusher = threading.Event()
    try:
        if request['kind'] == 'analyze':
            # Stages and shares are in app_core/analysis_progress.py; analysis results do not depend on them.
            fonts_ready = matplotlib_cache_ready(paths)
            tracker = AnalysisProgress(stage / 'analysis-progress.json', fonts=not fonts_ready)
            tracker.enter('start', 0)
            start_flusher(tracker, stop_flusher)
            starting = tracker.part('start')
            from telemetry import analyze  # numpy, pyarrow, libxrk: the main part of startup
            starting(.7)
            import pyarrow.parquet as pq
            from comparison import build_payload
            from temperatures import load_temperatures
            starting(1)
            if not fonts_ready:
                # One-time build of the matplotlib font cache, as a separate named stage.
                tracker.enter('fonts', tracker.span('fonts')[0])
                import matplotlib
                matplotlib.use('Agg')
                import matplotlib.font_manager  # noqa: F401  (builds and saves the cache)
            output, summary = analyze(Path(request['source']), stage / 'analysis', manifest=request.get('manifest', {}),
                                      on_progress=tracker.part('analyze'), on_stage=tracker.enter)
            tracker.enter('laps')
            payload_progress = tracker.part('payload')
            table = pq.read_table(output / 'gps.parquet')
            gps = {key: table[key].to_numpy() for key in table.column_names}
            rpm = None
            if (output / 'rpm.parquet').exists():
                table = pq.read_table(output / 'rpm.parquet')
                rpm = {key: table[key].to_numpy() for key in table.column_names}
            payload = build_payload(summary, gps, rpm, temperatures=load_temperatures(output, summary), on_progress=lambda value: payload_progress(.6 * value))
            (output / 'laps').mkdir()
            metadata = {**payload, 'laps': []}
            for index, lap in enumerate(payload['laps']):
                lap = {**lap, 'session_id': payload['session_id'], 'id': payload['session_id'] + ':' + str(lap['lap'])}
                write_json(output / 'laps' / (str(lap['lap']) + '.json'), lap)
                metadata['laps'].append({key: value for key, value in lap.items() if key not in ARRAYS})
                payload_progress(.6 + .39 * (index + 1) / len(payload['laps']))
            write_json(output / 'viewer-metadata.json', metadata)
            tracker.report(1)
            result = {'output': str(output), 'summary': summary}
        else:
            from app_core import device_service
            # Cancellation (AnalysisService.worker sends SIGTERM): finish the current exchange and close
            # the connection in order instead of dying mid-reply; the parent kills after a few seconds anyway.
            signal.signal(signal.SIGTERM, lambda signum, frame: device_service.STOP.set())
            result = device_service.execute(request)
        write_json(stage / 'result.json', result)
        return 0
    except Exception as exc:
        write_json(stage / 'result.json', {'error': type(exc).__name__ + ': ' + str(exc)})
        return 1
    finally:
        stop_flusher.set()
