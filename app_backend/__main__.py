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
    parser.add_argument('--migrate-library')
    parser.add_argument('--diagnostics', action='store_true')
    args = parser.parse_args(argv)
    if args.worker:
        from app_backend.worker import main as worker_main
        return worker_main()
    if args.diagnostics:
        # Shell report for when the service failed to start or crashed: no library lock,
        # read-only. Input is the shell's JSON on stdin, output is JSON.
        from app_core.diagnostics import standalone_report
        try:
            shell = json.loads(sys.stdin.readline() or '{}')
            report = standalone_report(args.data_dir or os.environ.get('LAPSCOPE_DATA_DIR'), shell if isinstance(shell, dict) else {})
            print(json.dumps(report, ensure_ascii=False), flush=True)
            return 0
        except Exception as exc:
            print(json.dumps({'error': type(exc).__name__ + ': ' + str(exc)}, ensure_ascii=False), flush=True)
            return 1
    from app_core.library_migration import library_lock, migrate_library
    from app_core.paths import BUNDLE_ID
    from pathlib import Path
    root = Path(args.data_dir or os.environ.get('LAPSCOPE_DATA_DIR') or
                Path.home() / 'Library' / 'Application Support' / BUNDLE_ID).resolve()
    with library_lock(root):
        if args.migrate_library:
            try:
                result = migrate_library(args.migrate_library, root)
                print(json.dumps(result), flush=True)
                return 0
            except Exception as exc:
                print(json.dumps({'error': str(exc)}, ensure_ascii=False), flush=True)
                return 1
        return run_service(args)


def run_service(args):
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
    from app_backend.native import NativeChannel
    from app_core.diagnostics import ERRORS, install_hooks
    install_hooks()
    channel = NativeChannel()
    paths = Paths(args.data_dir)
    library = Library(paths)
    jobs = Jobs(library)
    service = AnalysisService(library)
    api = API(library, jobs, service, token)
    def community_browser(url, attempt):
        channel.emit({'event': 'authentication', 'url': url, 'attempt': attempt})
    api.community_browser = community_browser
    if hello.get('apple_native') == 1:
        # The shell is signed with the Sign in with Apple entitlement: system sheet instead of a web window.
        def community_apple(show, attempt):
            channel.emit({'event': 'apple_signin', 'attempt': attempt, 'show': bool(show)})
        api.community_apple = community_apple
    if hello.get('keychain') == 1:
        # Old/test controllers without a bridge keep the token only in process memory.
        api.native_keychain = channel
    stop = threading.Event()
    def request_stop(*_):
        stop.set()
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    thread = threading.Thread(target=api.server.serve_forever, daemon=True)
    thread.start()
    channel.emit({'port': api.server.server_address[1]})

    def read_commands():
        try:
            for line in sys.stdin:
                try:
                    request = json.loads(line)
                    if request.get('command') == 'shutdown':
                        break
                    if request.get('command') == 'keychain_result':
                        channel.resolve(request)
                    if request.get('command') == 'auth_callback' and api.community is not None:
                        callback, attempt = request.get('url', ''), request.get('attempt', '')
                        if isinstance(callback, str) and len(callback) < 16384 and isinstance(attempt, str):
                            # Don't wait for auth.lock in the stdin thread: the lock holder may be waiting for
                            # keychain_result, which arrives only through this thread.
                            threading.Thread(target=api.community.auth.native_callback,
                                             args=(callback, attempt), daemon=True).start()
                    if request.get('command') == 'apple_result' and api.community is not None:
                        attempt, code, error = request.get('attempt'), request.get('code', ''), request.get('error', '')
                        if isinstance(attempt, str) and isinstance(code, str) and isinstance(error, str):
                            threading.Thread(target=api.community.auth.apple_result,
                                             args=(attempt, code, error), daemon=True).start()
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
                    ERRORS.record('native request', '%s: %s' % (type(exc).__name__, exc), exc)
                    print('Native request failed: ' + str(exc), file=sys.stderr, flush=True)
        finally:
            channel.close()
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
