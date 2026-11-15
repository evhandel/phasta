#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_dir"
if [ "${1:-}" = "--arch" ]; then test "${2:-}" = arm64 || { echo 'Only arm64 is supported.' >&2; exit 1; }; shift 2; fi
test "$#" = 0 || { echo 'Usage: build-macos.sh [--arch arm64]' >&2; exit 1; }
if [ -d /Applications/Xcode.app/Contents/Developer ]; then export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"; fi
python="$project_dir/.venv-build/bin/python"
test -x "$python"
"$python" -m pip check
"$python" -m unittest discover -s tests -p 'test_*.py'
node --test tests/test_*.js
./scripts/test-wifi-setup.sh
mkdir -p build/licenses .cache/swift-modules
export PYINSTALLER_CONFIG_DIR="$project_dir/.cache/pyinstaller"
"$python" scripts/collect-macos-licenses.py build/licenses
# Give PyInstaller the final icon from the beginning: Finder must never cache
# the generic Python icon while the native application bundle is assembled.
xcrun swiftc -module-cache-path "$project_dir/.cache/swift-modules" -framework AppKit scripts/make-app-icon.swift -o build/make-app-icon
build/make-app-icon build/Phasta.iconset
iconutil -c icns build/Phasta.iconset -o build/Phasta.icns
"$python" -m PyInstaller --clean --noconfirm packaging/macos/backend.spec
# Assemble and sign a new bundle before publishing it. A running PyInstaller
# backend still reads modules from the executable at its original path.
release_dir=$(mktemp -d "$project_dir/dist/release.XXXXXX")
app_dir="$release_dir/Phasta.app"
ditto dist/PhastaRuntime.app "$app_dir"
xcrun swiftc -swift-version 5 -target arm64-apple-macosx14.0 -module-cache-path "$project_dir/.cache/swift-modules" \
  -framework AppKit -framework WebKit -framework Security -framework CoreWLAN -framework CoreLocation macos/Phasta/App.swift macos/Phasta/WiFiSetup.swift -o "$app_dir/Contents/MacOS/Phasta"
"$python" - "$app_dir/Contents/Info.plist" <<'PY'
import plistlib, sys
plist = {
 'CFBundleIdentifier': 'org.local.lapscope', 'CFBundleName': 'Phasta',
 'CFBundleDisplayName': 'Phasta', 'CFBundleExecutable': 'Phasta', 'CFBundlePackageType': 'APPL',
 'CFBundleShortVersionString': '0.3.3', 'CFBundleVersion': '8', 'CFBundleIconFile': 'Phasta.icns',
 'LSMinimumSystemVersion': '14.0', 'NSHighResolutionCapable': True,
 'NSHumanReadableCopyright': 'Phasta contributors. GPL-3.0-or-later.',
 'NSLocalNetworkUsageDescription': 'Phasta ищет MyChron в локальной Wi-Fi сети и скачивает выбранные записи для анализа.',
 'NSLocationUsageDescription': 'Phasta использует доступ к геолокации для отображения имён Wi-Fi сетей и подключения к сети MyChron. Координаты не запрашиваются.',
 'NSLocationWhenInUseUsageDescription': 'Phasta использует доступ к геолокации для отображения имён Wi-Fi сетей и подключения к сети MyChron. Координаты не запрашиваются.',
 'NSAppTransportSecurity': {'NSAllowsLocalNetworking': True},
 'CFBundleDocumentTypes': [{'CFBundleTypeName': 'MyChron recording', 'CFBundleTypeRole': 'Viewer',
                           'LSHandlerRank': 'Alternate', 'CFBundleTypeExtensions': ['xrz', 'hrz', 'xrk']}],
}
with open(sys.argv[1], 'wb') as f: plistlib.dump(plist, f)
PY
./scripts/sign-macos.sh --app "$app_dir"
"$app_dir/Contents/MacOS/Phasta" --self-test
"$python" - "$app_dir" <<'PY'
import os, subprocess, sys
from pathlib import Path

bundle = Path(sys.argv[1])
dist = bundle.parent.parent
alias = dist / 'Phasta.app'
if alias.is_dir() and not alias.is_symlink():
    # Migrate the original, unversioned build only once it is no longer in use.
    processes = subprocess.check_output(['/bin/ps', '-axww', '-o', 'comm='], text=True).splitlines()
    if any(path.strip().startswith(str(alias / 'Contents') + '/') for path in processes):
        raise SystemExit(f'Quit the running copy at {alias} and build again.')
    else:
        from tempfile import mkdtemp
        alias.rename(Path(mkdtemp(prefix='previous.', dir=dist)) / 'Phasta.app')
if not alias.exists() or alias.is_symlink():
    link = bundle.parent / 'default-link'
    link.symlink_to(bundle.relative_to(dist))
    os.replace(link, alias)
# Retire the old public alias only after the canonical path is published.
legacy_alias = dist / 'Phasta-latest.app'
if legacy_alias.is_symlink():
    legacy_alias.unlink()
PY
echo "Built $project_dir/dist/Phasta.app"
