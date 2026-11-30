# SPDX-License-Identifier: GPL-3.0-or-later
"""Встроенная демо-сессия для пустой библиотеки.

В сборку входит каталог demo/: исходная запись demo_session.xrk (RIM Kart, 14.11.2026) и её готовый анализ
(demo/prepared/ + demo/demo.json). «Открыть демо» копирует их в библиотеку как обычную
готовую сессию — без воркера и без ожидания анализа. Пакет собирается из записи
скриптом scripts/build-demo-session.py тем же конвейером, что и обычный импорт;
при смене ANALYSIS_VERSION тесты требуют пересобрать пакет.

В пакете имя пилота заменено на DEMO_DRIVER, серийный номер логгера удалён.
Исходная запись хранится без изменений (это оригинал, его можно скачать из сессии).

demo.json хранит и `sectors` — готовую разметку трассы (границы S1/S2 на DEMO_GATES_M
по опорному кругу, S3 — до финиша) с уже посчитанными временами секторов: install()
сразу привязывает демо к конфигурации трассы и кладёт времена в кэш
(Library.install_package_sectors), поэтому секторы и theoretical best видны без
«Пересчитать сектора» и без фонового задания. При смене sectors.ALGORITHM_VERSION
тесты тоже требуют пересобрать пакет.

demo.json также хранит `outline` — схему трассы в формате Library.track_outline(row);
preview() отдаёт её с трассой и лучшим кругом для строки демо на пустом экране
(эксперимент: без поля строка просто рисуется без миниатюры).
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
# Конец S1 и S2 в метрах по опорному кругу от старта/финиша; S3 идёт до финиша. Обе границы —
# в конце прямых перед торможением; секторы примерно равной длины (465 / 425 / 389 м из 1279 м).
DEMO_GATES_M = (465., 890.)
DEMO_SECTOR_NAMES = ['S1', 'S2', 'S3']
# Производные файлы, которые приложение не читает (отчёт CLI, CSV, превью), в пакет не кладутся.
EXCLUDED_FILES = {'compare.html', 'gps.csv', 'laps.csv', 'rpm.csv', 'preview.png', 'parser.log'}
# Поля метаданных прибора, которые не распространяются вместе с демо.
REMOVED_METADATA = {'Logger ID'}


def demo_root():
    return resources() / DEMO_DIR


def available():
    root = demo_root()
    return (root / DEMO_RECORDING).is_file() and (root / DEMO_MANIFEST).is_file()


def scrub(value):
    """Имя пилота → DEMO_DRIVER, серийный номер логгера и путь к исходнику — убрать."""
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
    """Сохранить готовую сессию библиотеки как демо-пакет (для scripts/build-demo-session.py).

    Во временной библиотеке сборки заодно создаётся конфигурация трассы демо — так её
    времена секторов считаются тем же кодом, что и в приложении."""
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
    """Разметка демо тем же путём, что редактор трасс: опорный круг, границы, расчёт по GPS."""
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
    # Производные поля опорной линии и границ validate_layout пересчитывает при установке.
    layout = {'reference': {key: version['reference'][key] for key in ('origin', 'points', 'source_lap_id', 'source_lap')},
              'gates': [{key: gate[key] for key in ('position_m', 'width_m', 'angle_deg')} for gate in version['gates']],
              'sector_names': version['sector_names']}
    return {'track_name': track_name, 'configuration_name': DEMO_CONFIGURATION_NAME, 'direction': 'as_recorded',
            'layout': layout, 'algorithm_version': ALGORITHM_VERSION, 'length_m': version['reference']['length_m'],
            'results': result['laps'], 'theoretical_best_ms': result['summary']['theoretical_best_ms']}


def preview():
    """Короткое описание пакета для пустой библиотеки — без установки; None, если демо нет в сборке."""
    if not available():
        return None
    manifest = json.loads((demo_root() / DEMO_MANIFEST).read_text(encoding='utf-8'))
    summary = manifest.get('summary') or {}
    best = summary.get('best_full_lap') or {}
    outline = manifest.get('outline')
    return {'available': True, 'track_name': summary.get('track') or '', 'lap_count': summary.get('lap_count'),
            'best_lap': best.get('time') or '', 'outline': outline if isinstance(outline, list) else []}


def install(library, language=None):
    """Добавить демо в библиотеку готовой сессией; повтор возвращает уже добавленную."""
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
            # Разметка ставится одной транзакцией; без неё только что добавленную демо не оставлять.
            if not known:
                library.delete_session(row['id'])
            raise
    return library.describe(row)
