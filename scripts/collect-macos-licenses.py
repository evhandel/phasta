#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Collect notices from the actual PyInstaller analysis, before signing.

No network access. Missing notices and unknown code owners stop the build.
This inventory is not a legal determination or a corresponding-source archive.
"""
from __future__ import annotations

import hashlib
import html
import importlib.metadata
import json
from pathlib import Path
import re
import shutil
import sys
import sysconfig

ROOT = Path(__file__).resolve().parents[1]
NOTICE_WORDS = ('license', 'licence', 'copying', 'copyright', 'notice')
NATIVE_LICENSES = {
    'openssl@3': 'Apache-2.0', 'expat': 'MIT', 'mpdecimal': 'BSD-2-Clause',
    'sqlite': 'blessing', 'zstd': '(BSD-3-Clause OR GPL-2.0-only) AND MIT',
}
# Labels read from the shipped texts when wheel metadata is empty/ambiguous.
# Keep these version-specific; the complete text is always the authority.
REVIEWED_LABELS = {
    ('cycler', '0.12.1'): 'BSD-3-Clause',
    ('kiwisolver', '1.5.1'): 'BSD-3-Clause',
    ('libxrk', '0.13.0'): 'MIT',
    ('matplotlib', '3.11.2'): 'Matplotlib license and bundled third-party notices',
    ('python-dateutil', '3.0.0'): 'Apache-2.0 and BSD-3-Clause; see license texts',
}
# Notices whose names do not look like licenses. Adobe's permission for the AFM files
# of the 14 base PDF fonts requires shipping this readme along with them.
EXTRA_NOTICES = {
    'matplotlib': ('matplotlib/mpl-data/fonts/pdfcorefonts/readme.txt',),
}
# Data that a backend with Agg only does not read: GUI toolbar icons, examples
# (including third-party photos/images) and metrics of non-core Adobe fonts without
# permission text in the wheel. Checked 24.11.2026 on matplotlib 3.11.2: the preview and its
# tests work without them. See THIRD_PARTY.md, "Fonts and images" (Шрифты и изображения).
UNUSED_DATA = (
    re.compile(r'matplotlib/mpl-data/(?:sample_data|images)/'),
    re.compile(r'matplotlib/mpl-data/fonts/afm/p[^/]*\.afm\Z'),
)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def is_notice(path):
    return any(path.name.lower().startswith(word) for word in NOTICE_WORDS)


def python_notice(prefix, stdlib):
    for path in (stdlib / 'LICENSE.txt', prefix / 'LICENSE',
                 prefix / 'Resources/English.lproj/License.rtf'):
        if path.is_file() and path.stat().st_size:
            return path
    raise RuntimeError('Python license is missing; refusing to package the runtime')


def copy_notices(out, component, pairs):
    result = []
    for source, relative in sorted(pairs, key=lambda pair: str(pair[1])):
        if not source.is_file() or not source.stat().st_size:
            raise RuntimeError(f'Missing or empty notice for {component}: {relative}')
        destination = out / component / relative
        if not destination.resolve().is_relative_to(out.resolve()):
            raise RuntimeError('Unsafe notice path')
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
        result.append({'path': destination.relative_to(out).as_posix(), 'sha256': digest(destination)})
    if not result:
        raise RuntimeError(f'No license text for bundled component {component}')
    return result


def exclude_unused_data(datas):
    """Removes verified unused third-party data from the PyInstaller datas."""
    return [entry for entry in datas if not any(rule.match(str(entry[0])) for rule in UNUSED_DATA)]


def distribution_notices(distribution):
    pairs = [(Path(distribution.locate_file(item)), Path(str(item)))
             for item in distribution.files or [] if is_notice(item)]
    name = distribution.metadata['Name']
    files = {str(item): item for item in distribution.files or []}
    for extra in EXTRA_NOTICES.get(name.lower(), ()):
        if extra not in files:
            raise RuntimeError(f'Review notice location for {name}: {extra}')
        pairs.append((Path(distribution.locate_file(files[extra])), Path(extra)))
    if pairs:
        return pairs
    # A changed wheel version must be reviewed rather than guessed.
    return pinned_notices(distribution.metadata['Name'], distribution.version)


def pinned_notices(name, version):
    pairs = []
    fallback = ROOT / 'packaging/macos/licenses' / f'{name.lower()}-{version}'
    provenance = fallback / 'provenance.json'
    if provenance.is_file():
        record = json.loads(provenance.read_text())
        if record['name'].lower() != name.lower() or record['version'] != version:
            raise RuntimeError('License fallback version mismatch')
        for item in record['files']:
            source = fallback / item['file']
            if digest(source) != item['sha256']:
                raise RuntimeError('License fallback hash mismatch')
            pairs.append((source, Path(item['file'])))
        pairs.append((provenance, Path('provenance.json')))
    return pairs


def homebrew_keg(path):
    return next((p for p in path.parents if (p / 'INSTALL_RECEIPT.json').is_file()), None)


def collect(out, entries, binaries, distributions=None):
    out = Path(out)
    if out.absolute() != ROOT / 'build/licenses' or out.is_symlink():
        raise RuntimeError('Expected the dedicated build/licenses staging directory')
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    distributions = list(distributions if distributions is not None else importlib.metadata.distributions())
    owners = {}
    for distribution in distributions:
        for item in distribution.files or []:
            owners[Path(distribution.locate_file(item)).resolve()] = distribution
    selected, native = {}, {}
    components, native_entries = [], []
    python_root = Path(sys.base_prefix).resolve()

    def owner(source):
        path = Path(source).resolve()
        distribution = owners.get(path)
        if distribution is not None:
            name = distribution.metadata['Name']
            selected[name] = distribution
            relative = path.relative_to(Path(distribution.locate_file('')).resolve())
            return name, f'wheel:{name}=={distribution.version}/{relative}'
        if path.is_relative_to(python_root):
            return 'Python', 'CPython/' + str(path.relative_to(python_root))
        keg = homebrew_keg(path)
        if keg is not None:
            name = 'homebrew-' + keg.parent.name
            native[name] = keg
            return name, f'Homebrew:{keg.parent.name}/{keg.name}/' + str(path.relative_to(keg))
        if path.is_relative_to(ROOT) and not path.is_relative_to(ROOT / '.venv-build'):
            return 'Phasta', 'repository/' + str(path.relative_to(ROOT))
        raise RuntimeError(f'Unmapped packaged code: {path.name}')

    for name, source, kind in entries:
        if source and kind in ('PYMODULE', 'PYSOURCE', 'EXTENSION', 'BINARY', 'DATA'):
            if kind != 'DATA' or Path(source).resolve() in owners:
                owner(source)
    for destination, source, kind in binaries:
        if kind == 'SYMLINK':
            continue
        name, origin = owner(source)
        native_entries.append({'destination': destination, 'component': name,
                               'source': origin, 'source_sha256': digest(Path(source))})
    for name, distribution in sorted(selected.items(), key=lambda pair: pair[0].lower()):
        expression = REVIEWED_LABELS.get((name, distribution.version)) or distribution.metadata.get('License-Expression')
        if not expression:
            label = distribution.metadata.get('License', '')
            expression = label if label and len(label) < 160 else 'See license texts'
        components.append({
            'name': name, 'version': distribution.version, 'license': expression,
            'source': f'https://pypi.org/project/{name}/{distribution.version}/',
            'notices': copy_notices(out, name, distribution_notices(distribution)),
            'scope': 'Installed wheel; complete supplied notices include bundled subcomponents. '
                     'Wheel version is not a version claim for each embedded library.',
        })
    notice = python_notice(python_root, Path(sysconfig.get_path('stdlib')))
    components.append({'name': 'Python', 'version': sys.version.split()[0], 'license': 'PSF-2.0 and included notices',
                       'source': f'https://www.python.org/downloads/release/python-{sys.version_info.major}{sys.version_info.minor}{sys.version_info.micro}/',
                       'notices': copy_notices(out, 'Python', [(notice, Path(notice.name))])})
    for name, keg in sorted(native.items()):
        formula_name = keg.parent.name
        formula = (keg / '.brew' / f'{formula_name}.rb').read_text()
        url = re.search(r'^  url "([^"]+)"', formula, re.M)
        checksum = re.search(r'^  sha256 "([a-f0-9]+)"', formula, re.M)
        if not url or not checksum or formula_name not in NATIVE_LICENSES:
            raise RuntimeError(f'Review native component metadata: {name}')
        pairs = [(p, Path(p.name)) for p in keg.iterdir() if p.is_file() and is_notice(p)]
        receipt = json.loads((keg / 'INSTALL_RECEIPT.json').read_text())
        version = receipt['source']['versions']['stable']
        if formula_name == 'zstd':
            extra = pinned_notices(formula_name, version)
            if not extra:
                raise RuntimeError('Review embedded divsufsort notice for this zstd version')
            pairs += extra
        if formula_name == 'sqlite':
            header = (keg / 'include/sqlite3.h').read_text()
            if 'The author disclaims copyright' not in header[:600]:
                raise RuntimeError('SQLite notice not found')
            sqlite_notice = out / 'sqlite-notice.txt'
            sqlite_notice.write_text(header.split('*************************************************************************', 1)[0] + '*/\n')
            pairs.append((sqlite_notice, Path('NOTICE.txt')))
        notices = copy_notices(out, name, pairs)
        if formula_name == 'sqlite':
            sqlite_notice.unlink()
        components.append({'name': name, 'version': version,
                           'package_revision': keg.name, 'license': NATIVE_LICENSES[formula_name],
                           'source': url.group(1), 'source_archive_sha256': checksum.group(1), 'notices': notices})
    components += [
        {'name': 'Phasta', 'version': 'local source build', 'license': 'GPL-3.0-or-later',
         'source': 'https://github.com/evhandel/phasta',
         'notices': copy_notices(out, 'Phasta', [(ROOT / 'LICENSE', Path('LICENSE.txt')), (ROOT / 'THIRD_PARTY.md', Path('THIRD_PARTY.md'))])},
        {'name': 'MyChron Wi-Fi upstream', 'version': '99a1efb4c46f50b2f64489434f1d2e99e94db56f',
         'license': 'GPL-3.0-or-later', 'source': 'https://github.com/TheAngryRaven/mychron-wifi-spec',
         'notices': copy_notices(out, 'mychron-wifi', [(ROOT / 'vendor/mychron_wifi/LICENSE', Path('LICENSE.txt'))])},
        {'name': 'Red Hat fonts', 'version': '1.030 (google/fonts, unmodified)', 'license': 'OFL-1.1',
         'source': 'https://github.com/RedHatOfficial/RedHatFont', 'notices': copy_notices(out, 'RedHatFonts', [(ROOT / 'web/fonts/OFL.txt', Path('OFL.txt'))])},
    ]
    manifest = {'schema': 1, 'components': sorted(components, key=lambda c: (c['name'] != 'Phasta', c['name'].lower())),
                'binaries': sorted(native_entries, key=lambda b: b['destination']),
                'limitations': ['Source archive for this exact Phasta build is not supplied by this inventory.',
                                'Embedded/static subcomponents are covered by supplier notices; exhaustive independent source/version verification remains a release audit.']}
    (out / 'manifest.json').write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n')
    render(out, manifest)
    return manifest


def render(out, manifest):
    escape = html.escape
    sections = []
    for component in manifest['components']:
        texts = []
        for notice in component['notices']:
            path = out / notice['path']
            if path.suffix == '.json':
                continue  # Provenance is retained in the package inventory.
            texts.append(f'<details><summary>{escape(path.name)}</summary><pre>{escape(path.read_text(errors="replace"))}</pre></details>')
        sections.append(f'<section><h2>{escape(component["name"])} <small>{escape(component["version"])}</small></h2>'
                        f'<p>{escape(component["license"])}</p>' + ''.join(texts) + '</section>')
    for language in ('ru', 'en'):
        ru = language == 'ru'
        title = 'Лицензии и исходники' if ru else 'Licenses and source code'
        intro = ('Phasta — свободное ПО под GPL-3.0-or-later. Разрешены использование, изменение и распространение на условиях лицензии. '
                 'Программа предоставляется без гарантий. Уведомления компонентов доступны ниже без интернета.' if ru else
                 'Phasta is free software under GPL-3.0-or-later. You may use, modify and redistribute it under that license. '
                 'It comes without warranty. Component notices are available below offline.')
        source_text = ('Репозиторий проекта и инструкции сборки' if ru else 'Project repository and build instructions')
        caveat = ('Это локальная сборка. Ссылка на репозиторий не подтверждает наличие полного архива исходников именно этой сборки; '
                  'его подготовка и проверка остаются частью публичного выпуска.' if ru else
                  'This is a local build. The repository link does not establish availability of complete corresponding source '
                  'for this exact build; preparing and verifying that archive remains part of public release work.')
        content = ''.join(sections)
        if ru:
            content = content.replace('See license texts', 'См. тексты лицензий').replace('local source build', 'локальная сборка')
        document = f'''<!doctype html><html lang="{language}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>{title} — Phasta</title><style>
:root {{ color-scheme: dark; font: 15px/1.55 -apple-system, sans-serif; background:#121113; color:#eeeef0 }}
body {{ max-width:900px; padding:28px; margin:auto }} h1 {{ font-size:28px }} h2 {{ font-size:18px }}
small {{ font-size:13px; font-weight:normal; color:#b5b2bc }} a {{ color:#b5c8ff }}
section {{ border-top:1px solid #454147; padding:12px 0 }} summary {{ cursor:pointer; padding:6px 0; overflow-wrap:anywhere }}
pre {{ white-space:pre-wrap; overflow-wrap:anywhere; font:12px/1.5 ui-monospace,monospace; padding:12px; background:#202023 }}
</style><h1>{title}</h1><p>{intro}</p>
<p><a href="https://github.com/evhandel/phasta">{source_text}</a></p><p>{caveat}</p>
{content}</html>'''
        (out / f'index-{language}.html').write_text(document)
