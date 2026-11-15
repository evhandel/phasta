#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
set -eu
test "${1:-}" = --app && test -d "${2:-}" || { echo 'Usage: sign-macos.sh --app path.app [--identity identity]' >&2; exit 1; }
app_dir=$2; shift 2
identity=-
if [ "${1:-}" = --identity ]; then identity=$2; shift 2; fi
test "$#" = 0
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
"$project_dir/.venv-build/bin/python" - "$app_dir" "$identity" <<'PY'
from pathlib import Path
import subprocess, sys
app, identity = Path(sys.argv[1]).resolve(), sys.argv[2]
flags = ['--force', '--sign', identity]
if identity != '-': flags += ['--timestamp', '--options', 'runtime']
magic = {b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca'}
for path in sorted(app.rglob('*'), key=lambda p: len(p.parts), reverse=True):
    if not path.is_file() or path.is_symlink(): continue
    with path.open('rb') as f: header = f.read(4)
    if header in magic:
        subprocess.run(['codesign', *flags, '--identifier', 'org.local.lapscope.' + path.name.replace('.', '-'), str(path)], check=True)
for path in sorted(app.rglob('*.framework'), key=lambda p: len(p.parts), reverse=True):
    if not path.is_symlink(): subprocess.run(['codesign', *flags, str(path)], check=True)
subprocess.run(['codesign', *flags, str(app)], check=True)
subprocess.run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True)
PY
