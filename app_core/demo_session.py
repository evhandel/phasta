# SPDX-License-Identifier: GPL-3.0-or-later
"""Built-in demo session for an empty library.

The build includes the demo/ directory: the source recording demo_session.xrk (RIM Kart, 14.11.2026) and its ready analysis
(demo/prepared/ + demo/demo.json). "Open demo" copies them into the library as an ordinary
ready session, with no worker and no waiting for analysis. The package is built from the recording
by scripts/build-demo-session.py using the same pipeline as a regular import;
when ANALYSIS_VERSION changes, the tests require rebuilding the package.

In the package the driver name is replaced with DEMO_DRIVER and the logger serial number is removed.
The source recording is stored unchanged (it is the original and can be downloaded from the session).

demo.json also stores `sectors`, the ready track layout (S1/S2 boundaries at DEMO_GATES_M
on the reference lap, S3 up to the finish) with already computed sector times: install()
immediately binds the demo to the track configuration and puts the times into the cache
(Library.install_package_sectors), so sectors and theoretical best are visible without
"Пересчитать сектора" and without a background job. When sectors.ALGORITHM_VERSION changes,
the tests also require rebuilding the package.

demo.json also stores `outline`, the track outline in the Library.track_outline(row) format;
preview() returns it with the track and best lap for the demo row on the empty screen
(experiment: without the field the row is simply drawn without a thumbnail).
"""
import json
from pathlib import Path
import shutil

from .paths import resources

DEMO_DIR = Path('demo')
DEMO_RECORDING = 'demo_session.xrk'
DEMO_MANIFEST = 'demo.json'
DEMO_ANALYSIS = 'prepared'
DEMO_DRIVER = 'Demo'
DEMO_KART = {'name': 'RM Senior', 'kart_type': 'sport'}
DEMO_TIRE = {'name': 'LeCont'}
DEMO_EVENT_NAME = {'ru': 'Демо-сессия', 'en': 'Demo session'}
DEMO_CONFIGURATION_NAME = {'ru': 'Демо', 'en': 'Demo'}
# End of S1 and S2 in meters along the reference lap from start/finish; S3 runs to the finish. Both boundaries are
# at the ends of straights before braking; sectors of roughly equal length (465 / 425 / 389 m of 1279 m).
DEMO_GATES_M = (465., 890.)
DEMO_SECTOR_NAMES = ['S1', 'S2', 'S3']
# Derived files the app does not read (CLI report, CSV, previews) are not put into the package.
EXCLUDED_FILES = {'compare.html', 'gps.csv', 'laps.csv', 'rpm.csv', 'preview.png', 'parser.log'}
# Device metadata fields that are not distributed with the demo.
REMOVED_METADATA = {'Logger ID'}


def demo_root():
    return resources() / DEMO_DIR


def available():
    root = demo_root()
    return (root / DEMO_RECORDING).is_file() and (root / DEMO_MANIFEST).is_file()


def scrub(value):
    """Driver name -> DEMO_DRIVER; remove the logger serial number and the source path."""
    if isinstance(value, list):
        return [scrub(item) for item in value]
    if not isinstance(value, dict):
        return value
    result = {}
    for key, item in value.items():
        if key in REMOVED_METADATA:
            continue
        if key in ('Driver', 'driver_display', 'pilota') and isinstance(item, str):
            result[key] = DEMO_DRIVER
        elif key == 'source' and isinstance(item, str):
            result[key] = ''
        else:
            result[key] = scrub(item)
    return result


def write_package(library, session_id, destination):
    """Save a ready library session as a demo package (for scripts/build-demo-session.py).

    The temporary build library also gets the demo track configuration, so its
    sector times are computed by the same code as in the app."""
    row = library.row(session_id)
    if row['status'] != 'ready':
        raise ValueError('Сессия не проанализирована: ' + str(row['error'] or row['status']))
    source = library.paths.root / row['original']
    derived = library.paths.root / row['derived']
    analysis = destination / DEMO_ANALYSIS
    shutil.rmtree(analysis, ignore_errors=True)
    files = []
    for path in sorted(derived.rglob('*')):
        relative = path.relative_to(derived)
        if path.is_dir() or relative.name in EXCLUDED_FILES:
            continue
        target = analysis / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if path.suffix == '.json':
            text = json.dumps(scrub(json.loads(path.read_text(encoding='utf-8'))), ensure_ascii=False, allow_nan=False)
            target.write_text(text, encoding='utf-8')
        else:
            shutil.copyfile(path, target)
        files.append(relative.as_posix())
    if source.resolve() != (destination / DEMO_RECORDING).resolve():
        shutil.copyfile(source, destination / DEMO_RECORDING)
    from .paths import ANALYSIS_VERSION
    manifest = {'sha256': session_id, 'recording': DEMO_RECORDING, 'analysis_version': ANALYSIS_VERSION,
                'files': files, 'summary': scrub(json.loads(row['summary'])), 'outline': library.track_outline(row),
                'sectors': _prepare_sectors(library, session_id)}
    (destination / DEMO_MANIFEST).write_text(json.dumps(manifest, ensure_ascii=False, indent=1, allow_nan=False) + '\n',
                                             encoding='utf-8')
    return manifest


def _prepare_sectors(library, session_id):
    """Demo layout through the same path as the track editor: reference lap, boundaries, GPS-based calculation."""
    from .sectors import ALGORITHM_VERSION, DEFAULT_GATE_WIDTH_M
    track_name = json.loads(library.row(session_id)['summary']).get('track') or 'Demo'
    reference = library.sector_reference(session_id)['reference']
    gates = [{'position_m': position, 'width_m': DEFAULT_GATE_WIDTH_M, 'angle_deg': 0.} for position in DEMO_GATES_M]
    library.create_track_configuration({'track_name': track_name, 'name': DEMO_CONFIGURATION_NAME['en'],
                                        'direction': 'as_recorded', 'reference': reference, 'gates': gates,
                                        'sector_names': DEMO_SECTOR_NAMES, 'session_id': session_id})
    result = library.session_sectors(session_id, calculate=True)
    if result['status'] != 'ready' or not result['summary']['theoretical_best_ms']:
        raise ValueError('Секторы демо не посчитались: ' + str(result.get('detail') or result['status']))
    version = result['version']
    # validate_layout recomputes the derived reference line and boundary fields on install.
    layout = {'reference': {key: version['reference'][key] for key in ('origin', 'points', 'source_lap_id', 'source_lap')},
              'gates': [{key: gate[key] for key in ('position_m', 'width_m', 'angle_deg')} for gate in version['gates']],
              'sector_names': version['sector_names']}
    return {'track_name': track_name, 'configuration_name': DEMO_CONFIGURATION_NAME, 'direction': 'as_recorded',
            'layout': layout, 'algorithm_version': ALGORITHM_VERSION, 'length_m': version['reference']['length_m'],
            'results': result['laps'], 'theoretical_best_ms': result['summary']['theoretical_best_ms']}


def preview():
    """Short package description for the empty library, without installing; None if the demo is not in the build."""
    if not available():
        return None
    manifest = json.loads((demo_root() / DEMO_MANIFEST).read_text(encoding='utf-8'))
    summary = manifest.get('summary') or {}
    best = summary.get('best_full_lap') or {}
    outline = manifest.get('outline')
    return {'available': True, 'track_name': summary.get('track') or '', 'lap_count': summary.get('lap_count'),
            'best_lap': best.get('time') or '', 'outline': outline if isinstance(outline, list) else []}


def install(library, language=None):
    """Add the demo to the library as a ready session; a repeat returns the one already added."""
    root = demo_root()
    if not available():
        raise FileNotFoundError('Демо-сессия не входит в эту сборку')
    manifest = json.loads((root / DEMO_MANIFEST).read_text(encoding='utf-8'))
    kart = library.add_catalog_entry('karts', DEMO_KART)
    tire = library.add_catalog_entry('tires', DEMO_TIRE)
    attributes = {'driver_name': DEMO_DRIVER, 'kart_type': DEMO_KART['kart_type'], 'kart_id': kart['id'], 'tire_id': tire['id'],
                  'event_name': DEMO_EVENT_NAME.get(language, DEMO_EVENT_NAME['en'])}
    try:
        known = bool(library.row(manifest['sha256']))
    except KeyError:
        known = False
    row = library.install_prepared(root / manifest['recording'], manifest['sha256'], root / DEMO_ANALYSIS,
                                   manifest['files'], manifest['analysis_version'], manifest['summary'], attributes)
    sectors = manifest.get('sectors')
    if sectors:
        names = sectors.get('configuration_name') or {}
        try:
            library.install_package_sectors(row['id'], {
                **sectors, 'package_id': manifest['sha256'],
                'configuration_name': names.get(language, names.get('en')) if isinstance(names, dict) else names})
        except BaseException:
            # The layout is set in one transaction; without it, don't leave the just-added demo.
            if not known:
                library.delete_session(row['id'])
            raise
    return library.describe(row)
