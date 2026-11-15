#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_dir"
if [ "$#" = 0 ]; then
    app_dir=dist/Phasta.app
else
    test "$#" = 2 && test "$1" = --app || { echo 'Usage: make-dmg.sh [--app path/Phasta.app]' >&2; exit 1; }
    app_dir=$2
fi
app_dir=$(CDPATH= cd -P -- "$app_dir" && pwd -P)
codesign --verify --deep --strict "$app_dir"
staging=$(mktemp -d "$project_dir/build/dmg.XXXXXX")
trap 'rm -rf "$staging"' EXIT HUP INT TERM
ditto "$app_dir" "$staging/Phasta.app"
ln -s /Applications "$staging/Applications"
cp packaging/macos/install-ru.txt "$staging/Read Me.txt"
hdiutil create -volname Phasta -srcfolder "$staging" -format UDZO -ov dist/Phasta-arm64.dmg
hdiutil verify dist/Phasta-arm64.dmg
"$project_dir/.venv-build/bin/python" - "$app_dir" <<'PY'
import hashlib, json, platform, plistlib, sys
from pathlib import Path
p = Path('dist/Phasta-arm64.dmg')
version = plistlib.loads((Path(sys.argv[1]) / 'Contents/Info.plist').read_bytes())['CFBundleShortVersionString']
manifest = {'app':'Phasta', 'version':version, 'architecture':'arm64', 'built_on_macos':platform.mac_ver()[0],
            'deployment_target':'14.0 (not tested on macOS 14)', 'signing':'ad-hoc local build',
            'dmg_bytes':p.stat().st_size, 'dmg_sha256':hashlib.file_digest(p.open('rb'), 'sha256').hexdigest(),
            'dependencies':Path('requirements-build-macos.lock.txt').read_text().splitlines()}
Path('dist/Phasta-build-manifest.json').write_text(json.dumps(manifest, indent=2)+'\n')
print(json.dumps(manifest, indent=2))
PY
