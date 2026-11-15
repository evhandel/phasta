"""Private native-controller protocol; session secrets are read only from stdin."""
import argparse
import json
import os
import signal
import sys
import threading


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--worker', action='store_true')
    parser.add_argument('--data-dir')
    args = parser.parse_args(argv)
    if args.worker:
        from app_backend.worker import main as worker_main
        return worker_main()
    first = sys.stdin.readline()
    if not first:
        return 1
    hello = json.loads(first)
    token = hello.get('token')
    if not isinstance(token, str) or len(token) < 32 or hello.get('protocol', 1) != 1:
        raise ValueError('Invalid private bootstrap protocol')
    from app_core.paths import Paths
    from app_core.library import Library
    from app_core.jobs import Jobs
    from app_core.analysis_service import AnalysisService
    from app_backend.api import API
    paths = Paths(args.data_dir)
    library = Library(paths)
    jobs = Jobs(library)
    service = AnalysisService(library)
    api = API(library, jobs, service, token)
    stop = threading.Event()
    def request_stop(*_):
        stop.set()
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    thread = threading.Thread(target=api.server.serve_forever, daemon=True)
    thread.start()
    print(json.dumps({'protocol': 1, 'port': api.server.server_address[1]}), flush=True)

    def read_commands():
        try:
            for line in sys.stdin:
                try:
                    request = json.loads(line)
                    if request.get('command') == 'shutdown':
                        break
                    if request.get('command') == 'import':
                        selected = request.get('paths')
                        if not isinstance(selected, list) or not selected or not all(isinstance(p, str) for p in selected):
                            continue
                        attributes = request.get('attributes', {})
                        if not isinstance(attributes, dict):
                            continue
                        jobs.submit('import', lambda cancel, update, paths=selected, attributes=attributes:
                                    service.import_paths(paths, cancel, update, attributes=attributes))
                except Exception as exc:
                    print('Native request failed: ' + str(exc), file=sys.stderr, flush=True)
        finally:
            stop.set()  # EOF also covers native crashes.
    threading.Thread(target=read_commands, daemon=True).start()
    parent = hello.get('parent_pid')
    while not stop.wait(.5):
        if parent:
            try:
                os.kill(int(parent), 0)
            except (ProcessLookupError, ValueError):
                stop.set()
    api.server.shutdown()
    api.server.server_close()
    jobs.close()
    library.close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
