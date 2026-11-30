#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Map every packaged Mach-O to a component and verify all notice hashes.

--write runs before signing. Read-only verification runs after signing and
records hashes of the final code outside the bundle (no self-referential hash).
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

MAGIC = {bytes.fromhex(value) for value in ('feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca')}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def machos(app):
    found = set()
    for path in app.rglob('*'):
        if not path.is_file() or path.is_symlink():
            continue
        with path.open('rb') as stream:
            if stream.read(4) in MAGIC:
                found.add(path.resolve())
    return found


def inventory(app):
    app = app.resolve()
    licenses = app / 'Contents/Resources/licenses'
    manifest = json.loads((licenses / 'manifest.json').read_text())
    components = {c['name']: c for c in manifest['components']}
    for component in components.values():
        if not component['notices']:
            raise RuntimeError('Missing component notices')
        for notice in component['notices']:
            path = (licenses / notice['path']).resolve()
            if not path.is_relative_to(licenses.resolve()) or sha(path) != notice['sha256']:
                raise RuntimeError(f'Notice integrity failure: {component["name"]}')
    mapped = {}
    for entry in manifest['binaries']:
        path = (app / 'Contents/Frameworks' / entry['destination']).resolve()
        if not path.is_relative_to(app) or not path.is_file():
            raise RuntimeError(f'Bundled binary missing: {entry["destination"]}')
        if entry['component'] not in components:
            raise RuntimeError('Binary has no component notice')
        mapped[path] = entry
    for executable, component in [('Phasta', 'Phasta'), ('phasta-backend', 'pyinstaller')]:
        path = (app / 'Contents/MacOS' / executable).resolve()
        if component not in components:
            raise RuntimeError(f'Missing executable notices: {component}')
        mapped[path] = {'component': component, 'source': 'repository/macos/Phasta' if component == 'Phasta' else 'PyInstaller bootloader + embedded Phasta/Python modules'}
    actual = machos(app)
    if actual != set(mapped):
        unknown = sorted(str(p.relative_to(app)) for p in actual - set(mapped))
        missing = sorted(str(p.relative_to(app)) for p in set(mapped) - actual)
        raise RuntimeError(f'Mach-O inventory mismatch: unknown={unknown}, missing={missing}')
    binaries = []
    for path in sorted(actual):
        dependencies = subprocess.check_output(['/usr/bin/otool', '-L', str(path)], text=True).splitlines()[1:]
        dependencies = [line.strip().split(' (compatibility version', 1)[0] for line in dependencies]
        if any(d.startswith('/') and not d.startswith(('/usr/lib/', '/System/Library/')) for d in dependencies):
            raise RuntimeError(f'External non-system dependency: {path.name}')
        binaries.append({'path': path.relative_to(app).as_posix(), **mapped[path], 'dependencies': dependencies})
    return {'schema': 1, 'components': manifest['components'], 'binaries': binaries, 'limitations': manifest['limitations']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, required=True)
    parser.add_argument('--write', action='store_true')
    parser.add_argument('--report', type=Path)
    args = parser.parse_args()
    app = args.app.resolve()
    result = inventory(app)
    destination = app / 'Contents/Resources/licenses/inventory.json'
    if args.write:
        destination.write_text(json.dumps(result, indent=2, ensure_ascii=False) + '\n')
        lines = ['# Packaged native code', '',
                 'Every row is a physical Mach-O file; aliases are resolved. Versions refer to the owning package.', '',
                 '| Binary | Component | Package version | License / notice |', '| --- | --- | --- | --- |']
        components = {c['name']: c for c in result['components']}
        for binary in result['binaries']:
            component = components[binary['component']]
            lines.append(f'| `{binary["path"]}` | {component["name"]} | {component["version"]} | {component["license"]} |')
        lines += ['', '## Scope', '', *result['limitations'], '']
        destination.with_suffix('.md').write_text('\n'.join(lines))
    elif json.loads(destination.read_text()) != result:
        raise RuntimeError('Packaged inventory differs from actual bundle')
    if args.report:
        report = {'ok': True, 'components': len(result['components']), 'mach_o_files': len(result['binaries']),
                  'inventory_sha256': sha(destination),
                  'signed_binary_sha256': {b['path']: sha(app / b['path']) for b in result['binaries']}}
        args.report.write_text(json.dumps(report, indent=2) + '\n')
    print(f'Licenses verified: {len(result["components"])} components, {len(result["binaries"])} Mach-O files')


if __name__ == '__main__':
    main()
