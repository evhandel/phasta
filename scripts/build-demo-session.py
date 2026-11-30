#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Build the ready-made demo session package in demo/ from the recording demo/demo_session.xrk.

The recording is analyzed by the regular import pipeline in a temporary library; the result
(without the CLI report, CSV and preview), with the driver name replaced and the logger serial
number removed, is saved to demo/prepared/ and demo/demo.json together with the ready sector
layout (app_core/demo_session.DEMO_GATES_M) and its times. Run after replacing the recording or
changing ANALYSIS_VERSION or sectors.ALGORITHM_VERSION:

    .venv/bin/python scripts/build-demo-session.py [path/to/new/recording.xrk]

The user's working library is not used.
"""
import argparse
import os
from pathlib import Path
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('recording', nargs='?', help='новая запись XRZ/HRZ/XRK; без аргумента — текущая запись пакета (demo_session.DEMO_RECORDING)')
    args = parser.parse_args()
    from app_core import demo_session
    destination = ROOT / demo_session.DEMO_DIR
    destination.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='phasta-demo-') as tmp:
        os.environ['LAPSCOPE_DATA_DIR'] = str(Path(tmp) / 'library')
        os.environ.setdefault('MPLCONFIGDIR', str(Path(tmp) / 'matplotlib'))
        source = Path(args.recording).expanduser().resolve() if args.recording else destination / demo_session.DEMO_RECORDING
        if source.suffix.lower() not in ('.xrz', '.hrz', '.xrk'):
            raise SystemExit('Нужна запись XRZ, HRZ или XRK')
        # The name inside the package is fixed: copy under it so source_name in the library stays the same.
        staged = Path(tmp) / demo_session.DEMO_RECORDING
        shutil.copyfile(source, staged)
        from app_core.analysis_service import AnalysisService
        from app_core.jobs import Cancellation
        from app_core.library import Library
        from app_core.paths import Paths
        library = Library(Paths(os.environ['LAPSCOPE_DATA_DIR']))
        try:
            results, errors = AnalysisService(library).import_files([staged], Cancellation(), lambda *a, **k: None)
            if errors or not results:
                raise SystemExit('Анализ не удался: ' + '; '.join(e['message'] for e in errors))
            manifest = demo_session.write_package(library, results[0]['id'], destination)
        finally:
            library.close()
    print('Демо-сессия: %s, кругов %s, файлов анализа %d, версия анализа %s' % (
        manifest['sha256'][:12], manifest['summary'].get('lap_count'), len(manifest['files']), manifest['analysis_version']))
    sectors = manifest['sectors']
    best = manifest['summary']['best_full_lap']['lap']
    row = next(item for item in sectors['results'] if item['lap'] == best)
    split = ' / '.join('%s %.3f' % (name, ms / 1000) for name, ms in zip(sectors['layout']['sector_names'], row['sector_ms']))
    eligible = sum(1 for item in sectors['results'] if item['eligible'])
    print('Секторы: опорный круг %.1f м, границы %s м, алгоритм %s; круг %s: %s; кругов с секторами %d; '
          'theoretical best %.3f' % (sectors['length_m'], ', '.join('%g' % g['position_m'] for g in sectors['layout']['gates']),
                                    sectors['algorithm_version'], best, split, eligible, sectors['theoretical_best_ms'] / 1000))


if __name__ == '__main__':
    main()
