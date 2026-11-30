#!/usr/bin/env python3
"""Acceptance checks against an actual bundled backend and the local recordings.

Uses an isolated library, clean PATH and unrelated working directory. No device
is contacted, original recordings are read-only, and generated evidence is kept.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import http.client
import json
import os
from pathlib import Path
import queue
import re
import runpy
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import threading
import time


ROOT = Path(__file__).resolve().parents[1]
TERMINAL = {'succeeded', 'completed', 'failed', 'cancelled', 'interrupted'}


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Backend:
    def __init__(self, executable, data_dir, parent_pid=None):
        started = time.monotonic()
        self.token = secrets.token_hex(32)
        self.data_dir = data_dir
        self.log = (data_dir.parent / (data_dir.name + '.stderr.log')).open('ab')
        self.process = subprocess.Popen(
            [str(executable)], cwd=data_dir.parent,
            env={'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(Path.home()),
                 'TMPDIR': os.environ.get('TMPDIR', '/tmp'), 'LAPSCOPE_DATA_DIR': str(data_dir)},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log,
            text=True, bufsize=1)
        self.messages = queue.Queue()
        self.reader = threading.Thread(target=self.read_messages, daemon=True)
        self.reader.start()
        self.send({'protocol': 1, 'token': self.token, 'parent_pid': parent_pid or os.getpid()})
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                message = self.messages.get(timeout=.1)
            except queue.Empty:
                require(self.process.poll() is None, 'Backend exited before ready')
                continue
            if 'port' in message:
                require(message.get('protocol') == 1, 'Unexpected backend protocol')
                self.port = message['port']
                self.startup_seconds = round(time.monotonic() - started, 3)
                return
        self.stop()
        raise TimeoutError('Backend did not become ready within 30 seconds')

    def read_messages(self):
        for line in self.process.stdout:
            try:
                self.messages.put(json.loads(line))
            except json.JSONDecodeError:
                self.messages.put({'unexpected_stdout': line})

    def send(self, value):
        self.process.stdin.write(json.dumps(value) + '\n')
        self.process.stdin.flush()

    def request(self, path, method='GET', body=None, auth=True, headers=None):
        request_headers = {'Host': f'127.0.0.1:{self.port}'}
        if auth:
            request_headers['Cookie'] = 'lapscope_session=' + self.token
        if body is not None:
            body = json.dumps(body).encode()
            request_headers['Content-Type'] = 'application/json'
        request_headers.update(headers or {})
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=30)
        try:
            connection.request(method, path, body=body, headers=request_headers)
            response = connection.getresponse()
            content = response.read()
            try:
                value = json.loads(content)
            except (ValueError, UnicodeDecodeError):
                value = content.decode('utf-8', 'replace')
            return response.status, value
        finally:
            connection.close()

    def get(self, path):
        status, value = self.request(path)
        require(status == 200, f'{path}: HTTP {status}: {value}')
        return value

    def jobs(self):
        value = self.get('/api/v1/jobs')
        return value if isinstance(value, list) else value['jobs']

    def sessions(self):
        value = self.get('/api/v1/sessions')
        return value if isinstance(value, list) else value['sessions']

    def import_files(self, paths):
        existing = {j['id'] for j in self.jobs()}
        self.send({'command': 'import', 'paths': [str(p) for p in paths]})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            new = [j for j in self.jobs() if j['id'] not in existing]
            if new:
                return new[0]['id']
            time.sleep(.05)
        raise TimeoutError('Native import command did not create a job')

    def wait_job(self, job_id, timeout=180):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            job = self.get('/api/v1/jobs/' + job_id)
            if job['status'] in TERMINAL:
                return job
            time.sleep(.1)
        raise TimeoutError(f'Job {job_id} did not finish')

    def wait_worker(self, timeout=20):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            found = subprocess.run(['/usr/bin/pgrep', '-P', str(self.process.pid)], capture_output=True, text=True)
            children = found.stdout.split()
            if children:
                return int(children[0])
            time.sleep(.025)
        raise TimeoutError('Analysis worker did not start')

    def stop(self):
        if self.process.poll() is None:
            try:
                self.send({'command': 'shutdown'})
                self.process.wait(timeout=15)
            except (BrokenPipeError, subprocess.TimeoutExpired):
                self.process.kill()
                self.process.wait(timeout=5)
                raise AssertionError('Backend did not shut down cleanly')
        self.log.close()
        if hasattr(self, 'port'):
            with socket.socket() as sock:
                require(sock.connect_ex(('127.0.0.1', self.port)) != 0, 'Backend port remains open')


def audit_bundle(app):
    binaries, versions, architectures, bad_paths = 0, Counter(), Counter(), []
    # Use the build's content audit, including the hash-checked demo allowlist.
    # The old extension-only check rejected the deliberately bundled demo XRK.
    checker_type = runpy.run_path(str(ROOT / 'scripts/check-bundle-contents.py'))['Checker']
    checker = checker_type(app)
    prohibited = checker.run()
    require(not prohibited, f'Bundle content audit failed: {prohibited}')
    for path in app.rglob('*'):
        if path.is_symlink() or not path.is_file():
            continue
        with path.open('rb') as stream:
            magic = stream.read(4)
        if magic not in (b'\xcf\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca'):
            continue
        binaries += 1
        dependencies = subprocess.check_output(['/usr/bin/otool', '-L', str(path)], text=True)
        for line in dependencies.splitlines()[1:]:
            dependency = line.strip().split(' (')[0]
            if dependency.startswith('/') and not dependency.startswith(('/usr/lib/', '/System/Library/')):
                bad_paths.append([str(path.relative_to(app)), dependency])
        commands = subprocess.check_output(['/usr/bin/otool', '-l', str(path)], text=True)
        versions.update(re.findall(r'\bminos\s+(\S+)', commands))
        architectures.update([subprocess.check_output(['/usr/bin/lipo', '-archs', str(path)], text=True).strip()])
    require(not bad_paths, f'External native dependencies: {bad_paths}')
    require(set(architectures) == {'arm64'}, f'Unexpected architecture: {architectures}')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(app)], check=True)
    return {'mach_o_files': binaries, 'architectures': dict(architectures), 'minimum_versions': dict(versions),
            'external_dependencies': bad_paths, 'private_files': prohibited, 'signature': 'verified'}


def compare_reference(data_dir, source_summary):
    reference = json.loads(source_summary.read_text())
    digest = reference['sha256']
    with sqlite3.connect(data_dir / 'library.sqlite') as db:
        row = db.execute('SELECT original,derived,status FROM sessions WHERE id=?', (digest,)).fetchone()
    require(row is not None and row[2] == 'ready', f'{reference["source_name"]}: missing ready session')
    require(sha(data_dir / row[0]) == digest, 'Imported original SHA differs')
    derived = data_dir / row[1]
    actual = json.loads((derived / 'summary.json').read_text())
    fields = ['sha256', 'lap_count', 'full_lap_count', 'best_full_lap', 'laps', 'quality', 'validation', 'validation_passed']
    # Historical opt-out exports did not inspect RPM. Compare signal details only
    # when the reference actually inspected it; every new analysis must try it.
    require(actual['rpm']['enabled'] is True, 'Automatic RPM detection did not run')
    if reference['rpm'].get('enabled'):
        fields.append('rpm')
    for field in fields:
        require(actual[field] == reference[field], f'{reference["source_name"]}: {field} changed')
    if not actual['rpm']['available']:
        for name in ('rpm.csv', 'rpm.parquet'):
            require(not (derived / name).exists(), f'Unavailable RPM was exported: {name}')
    compared = []
    for reference_file in sorted(source_summary.parent.iterdir()):
        if reference_file.suffix in {'.csv', '.parquet'}:
            # Old reports exported all-zero RPM; current analysis deliberately
            # omits unavailable channels. Metadata above must still match.
            if reference_file.name in {'rpm.csv', 'rpm.parquet'} and not actual['rpm']['available']:
                continue
            candidate = derived / reference_file.name
            require(candidate.is_file(), f'Missing {candidate}')
            require(sha(candidate) == sha(reference_file), f'{reference["source_name"]}: {reference_file.name} differs')
            compared.append(reference_file.name)
    require(sha(Path(reference['source'])) == digest, 'Source was modified')
    return {'source_name': reference['source_name'], 'sha256': digest, 'full_laps': actual['full_lap_count'],
            'best_ms': actual['best_full_lap']['duration_ms'], 'exact_files': compared,
            'summary_fields': fields}


def process_gone(pid, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(.05)
    return False


def recovery_checks(executable, work, source):
    """Fault injection is confined to processes and libraries created here."""
    data = work / 'recovery-library'
    backend = Backend(executable, data)
    checks = []
    try:
        job_id = backend.import_files([source])
        worker = backend.wait_worker()
        status, _ = backend.request('/api/v1/jobs/' + job_id + '/cancel', 'POST', {})
        require(status == 200, 'Cancellation request rejected')
        require(backend.wait_job(job_id)['status'] == 'cancelled', 'Active analysis did not cancel')
        require(process_gone(worker), 'Cancelled worker remains alive')
        require(not list((data / 'derived').rglob('summary.json')), 'Cancelled analysis was published')
        checks.append('active_analysis_cancellation_worker_exit_no_partial_publish')

        job_id = backend.import_files([source])
        worker = backend.wait_worker()
        os.kill(worker, signal.SIGKILL)
        require(backend.wait_job(job_id)['status'] == 'failed', 'Killed parser did not fail job')
        require(backend.get('/api/v1/health')['ok'], 'Parser crash killed controller')
        checks.append('parser_crash_isolated_from_controller')

        job_id = backend.import_files([source])
        worker = backend.wait_worker()
        # Wait for the worker's supervisor to start before simulating hard loss.
        time.sleep(.4)
        backend.process.kill()
        backend.process.wait(timeout=10)
        require(process_gone(worker), 'Worker survived controller crash')
        backend.stop()
        backend = Backend(executable, data)
        require(backend.get('/api/v1/jobs/' + job_id)['status'] == 'interrupted', 'Stale job not marked interrupted')
        require(all(s['status'] == 'interrupted' for s in backend.sessions()), 'Stale analysis not marked interrupted')
        recovered = backend.wait_job(backend.import_files([source]))
        require(recovered['status'] == 'completed', f'Retry after interruption failed: {recovered}')
        require(len(backend.sessions()) == 1 and backend.sessions()[0]['status'] == 'ready', 'Recovery duplicated original')
        checks.append('controller_crash_worker_exit_interrupted_state_retry')
    finally:
        backend.stop()

    parent = subprocess.Popen(['/bin/sleep', '60'])
    backend = Backend(executable, work / 'parent-exit-library', parent_pid=parent.pid)
    try:
        backend.import_files([source])
        worker = backend.wait_worker()
        parent.terminate()
        parent.wait(timeout=5)
        backend.process.wait(timeout=10)
        require(process_gone(worker), 'Worker survived native parent disappearance')
        checks.append('native_parent_disappearance_stops_controller_worker_and_port')
    finally:
        if parent.poll() is None:
            parent.terminate()
            parent.wait(timeout=5)
        backend.stop()
    return checks


def reanalysis_checks(backend, summary):
    reference = json.loads(summary.read_text())
    session_id = reference['sha256']
    route = '/api/v1/sessions/' + session_id + '/reanalyze'

    def submit(enabled):
        status, response = backend.request(route, 'POST', {'rpm': enabled})
        require(status == 202, f'Reanalysis request failed: {status}: {response}')
        return response['job']['id']

    require(backend.wait_job(submit(False))['status'] == 'completed', 'Legacy RPM request failed')
    item = next(s for s in backend.sessions() if s['id'] == session_id)
    require(item['rpm']['available'] is True, 'Legacy opt-out suppressed valid RPM')
    require(backend.wait_job(submit(True))['status'] == 'completed', 'RPM reanalysis failed')
    compare_reference(backend.data_dir, summary)
    with sqlite3.connect(backend.data_dir / 'library.sqlite') as db:
        before = db.execute('SELECT derived,summary FROM sessions WHERE id=?', (session_id,)).fetchone()
    manifest = (backend.data_dir / 'manifests' / (session_id + '.json')).read_bytes()
    job_id = submit(False)
    worker = backend.wait_worker()
    os.kill(worker, signal.SIGKILL)
    require(backend.wait_job(job_id)['status'] == 'failed', 'Killed reanalysis did not fail')
    with sqlite3.connect(backend.data_dir / 'library.sqlite') as db:
        after = db.execute('SELECT derived,summary,status FROM sessions WHERE id=?', (session_id,)).fetchone()
    require(after[:2] == before and after[2] == 'ready', 'Failed reanalysis replaced the good report')
    require((backend.data_dir / 'manifests' / (session_id + '.json')).read_bytes() == manifest, 'Failed reanalysis changed RPM settings')
    compare_reference(backend.data_dir, summary)
    return ['rpm_reanalysis_automatic_despite_legacy_options_exact_parity', 'failed_reanalysis_preserves_previous_report_manifest_and_ready_state']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, default=ROOT / 'dist/Phasta.app')
    parser.add_argument('--work-dir', type=Path)
    parser.add_argument('--report', type=Path, default=ROOT / 'reports/macos-acceptance-results.json')
    args = parser.parse_args()
    app = args.app.resolve()
    work = (args.work_dir or ROOT / '.cache' / ('macos-acceptance-' + str(int(time.time())))).resolve()
    work.mkdir(parents=True, exist_ok=False)
    data = work / 'Библиотека с пробелами'
    result = {'app': str(app), 'work_dir': str(work), 'checks': [], 'recordings': []}
    backend = None
    try:
        result['bundle'] = audit_bundle(app)
        print('PASS bundle signature, architecture, dependencies and private-file audit', flush=True)
        executable = app / 'Contents/MacOS/phasta-backend'
        backend = Backend(executable, data)
        result['health'] = backend.get('/api/v1/health')
        result['startup_seconds'] = backend.startup_seconds
        listeners = subprocess.check_output(['/usr/sbin/lsof', '-nP', '-a', '-p', str(backend.process.pid), '-iTCP', '-sTCP:LISTEN'], text=True)
        require(f'127.0.0.1:{backend.port} (LISTEN)' in listeners and '*:' not in listeners, 'API listener is not limited to IPv4 loopback')
        result['checks'].append('listener_bound_to_ipv4_loopback_only')
        for path in ('/api/v1/health', '/api/v1/sessions', '/'):
            status, _ = backend.request(path, auth=False)
            require(status in (401, 403), f'Unauthenticated route accessible: {path}: {status}')
        for headers in ({'Host': 'attacker.example'}, {'Origin': 'https://attacker.example'}):
            status, _ = backend.request('/api/v1/sessions', headers=headers)
            require(status in (400, 403), f'Invalid Host/Origin accepted: {headers}: {status}')
        for path in ('/../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/api/v1/laps/..%2F..%2Fetc%2Fpasswd/samples'):
            status, _ = backend.request(path)
            require(status in (400, 403, 404), f'Path traversal accepted: {path}: {status}')
        status, _ = backend.request('/api/v1/imports', 'POST', {'paths': ['/etc/passwd']})
        require(status in (400, 403, 404), 'HTTP API accepted a filesystem path import')
        result['checks'].append('auth_host_origin_and_path_boundaries')
        summaries = sorted((ROOT / 'analysis').glob('*/summary.json'))
        require(len(summaries) == 9, f'Expected nine references, found {len(summaries)}')
        for summary in summaries:
            started = time.monotonic()
            source = Path(json.loads(summary.read_text())['source'])
            job = backend.wait_job(backend.import_files([source]))
            require(job['status'] in ('succeeded', 'completed'), f'Import failed: {source.name}: {job}')
            comparison = compare_reference(data, summary)
            comparison['import_seconds'] = round(time.monotonic() - started, 3)
            result['recordings'].append(comparison)
            print('PASS', source.name, flush=True)
        require(len(backend.sessions()) == 9, 'Library does not contain nine sessions')
        result['checks'].append('all_nine_imports_exact_source_laps_gps_rpm_exports')
        result['checks'].extend(reanalysis_checks(backend, summaries[7]))
        sampled = 0
        for session in backend.sessions():
            metadata = backend.get('/api/v1/sessions/' + session['id'] + '/laps')
            for lap in metadata['laps']:
                require(not any(isinstance(lap.get(k), list) for k in ('time_ms', 'speed_kmh', 'latitude_deg', 'longitude_deg', 'rpm')),
                        'Session metadata contains eager sample arrays')
                if lap['eligible']:
                    sample = backend.get('/api/v1/laps/' + lap['id'] + '/samples')
                    require(len(sample['time_ms']) == 1001 and sample['time_ms'][-1] == lap['duration_ms'], 'Lazy sample endpoint changed lap clock')
                    sampled += 1
                    break
        result['lazy_sampled_sessions'] = sampled
        result['checks'].append('metadata_excludes_arrays_selected_laps_load_on_demand')
        source = Path(json.loads(summaries[-2].read_text())['source'])
        job = backend.wait_job(backend.import_files([source]))
        require(job['status'] in ('succeeded', 'completed') and len(backend.sessions()) == 9, 'Deduplication failed')
        result['checks'].append('duplicate_import')
        corrupt = work / 'повреждённый файл.xrz'
        corrupt.write_bytes(b'not a telemetry recording\x00')
        job = backend.wait_job(backend.import_files([corrupt]))
        require(job['status'] == 'failed', f'Corrupt recording did not fail: {job}')
        require(sum(s['status'] == 'ready' for s in backend.sessions()) == 9, 'Corrupt import damaged ready library')
        result['checks'].append('corrupt_import_isolated')
        setting = {'offsets': {'acceptance-test': {'east': 1.25, 'north': -2.5}},
                   'google_maps_api_key': 'acceptance-secret-map-key-never-export'}
        status, _ = backend.request('/api/v1/settings', 'PUT', setting)
        require(status == 200, 'Settings write failed')
        status, exported = backend.request('/api/v1/export', 'POST', {'session_ids': [result['recordings'][7]['sha256']]})
        require(status == 200 and '<html' in exported, 'Standalone HTML export failed')
        require(backend.token not in exported and setting['google_maps_api_key'] not in exported, 'Export leaks session or map secret')
        require('/api/v1/' not in exported, 'Standalone HTML depends on local API')
        (work / 'export.html').write_text(exported)
        result['checks'].append('standalone_export_no_auth_or_maps_key')
        backend.stop()
        backend = Backend(executable, data)
        require(backend.get('/api/v1/settings')['offsets'] == setting['offsets'], 'Settings lost across random-port restart')
        require(sum(s['status'] == 'ready' for s in backend.sessions()) == 9, 'Library lost on restart')
        result['checks'].append('persistent_library_settings_and_clean_shutdown')
        backend.stop()
        backend = None
        result['checks'].extend(recovery_checks(executable, work, Path(json.loads(summaries[2].read_text())['source'])))

        same_name = work / 'same-name-inputs'
        for index, summary in enumerate(summaries[:2]):
            destination = same_name / str(index) / 'одинаковое имя.hrz'
            destination.parent.mkdir(parents=True)
            shutil.copyfile(json.loads(summary.read_text())['source'], destination)
        backend = Backend(executable, work / 'same-name-library')
        job = backend.wait_job(backend.import_files([same_name]))
        require(job['status'] == 'completed' and len(backend.sessions()) == 2, 'Different files with same name collide')
        require({s['id'] for s in backend.sessions()} == {result['recordings'][i]['sha256'] for i in (0, 1)}, 'Same-name originals changed')
        compressed = json.loads(summaries[5].read_text())
        xrk = Path(compressed['source']).with_suffix('.xrk')
        require(xrk.is_file(), 'Existing XRK fixture missing')
        job = backend.wait_job(backend.import_files([xrk]))
        require(job['status'] == 'completed', f'XRK import failed: {job}')
        with sqlite3.connect(backend.data_dir / 'library.sqlite') as db:
            derived = db.execute('SELECT derived FROM sessions WHERE id=?', (sha(xrk),)).fetchone()[0]
        xrk_summary = json.loads((backend.data_dir / derived / 'summary.json').read_text())
        require(xrk_summary['laps'] == compressed['laps'] and xrk_summary['quality'] == compressed['quality'], 'XRK and compressed original differ')
        require(sha(backend.data_dir / derived / 'gps.parquet') == sha(summaries[5].parent / 'gps.parquet'), 'XRK GPS export changed')
        backend.stop()
        backend = None
        result['checks'].append('same_name_distinct_files_and_folder_import')
        result['checks'].append('existing_xrk_import_matches_compressed_original')
        result['passed'] = True
    except Exception as error:
        result['passed'] = False
        result['error'] = repr(error)
        raise
    finally:
        if backend:
            backend.stop()
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
        print('Evidence:', args.report)


if __name__ == '__main__':
    main()
