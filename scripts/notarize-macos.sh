#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Explicit release action: upload one already Developer-ID-signed app or DMG.
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
usage() {
  echo 'Usage: notarize-macos.sh (--app path.app | --dmg path.dmg) --keychain-profile name [--output-dir directory]'
}
kind= artifact= profile= output_dir="$project_dir/dist/notarization"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --app|--dmg)
      test "$#" -ge 2 && test -z "$kind" || { usage >&2; exit 2; }
      kind=$1; artifact=$2; shift 2 ;;
    --keychain-profile)
      test "$#" -ge 2 || { usage >&2; exit 2; }
      profile=$2; shift 2 ;;
    --output-dir)
      test "$#" -ge 2 || { usage >&2; exit 2; }
      output_dir=$2; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
test -n "$kind" && test -n "$artifact" && test -n "$profile" || { usage >&2; exit 2; }
python="$project_dir/.venv-build/bin/python"
test -x "$python" || { echo 'Build environment .venv-build is required.' >&2; exit 1; }
if [ "$kind" = --app ]; then
  test -d "$artifact" && test "${artifact##*.}" = app || { echo 'Expected an existing .app bundle.' >&2; exit 2; }
  codesign --verify --deep --strict "$artifact"
else
  test -f "$artifact" && test "${artifact##*.}" = dmg || { echo 'Expected an existing .dmg file.' >&2; exit 2; }
  codesign --verify --strict "$artifact"
fi
signature=$(codesign --display --verbose=4 "$artifact" 2>&1)
case "$signature" in
  *'Authority=Developer ID Application:'*) ;;
  *) echo 'Requires Developer ID Application signing; no submission was made.' >&2; exit 1 ;;
esac
if [ "$kind" = --app ]; then
  case "$signature" in
    *'(runtime)'*) ;;
    *) echo 'App requires Hardened Runtime; no submission was made.' >&2; exit 1 ;;
  esac
fi
mkdir -p "$output_dir"
evidence=$(mktemp -d "$output_dir/submission.XXXXXX")
archive=
trap 'if [ -n "$archive" ]; then rm -f "$archive"; fi' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if [ "$kind" = --app ]; then
  archive="$evidence/application.zip"
  ditto -c -k --keepParent "$artifact" "$archive"
  upload=$archive
else
  upload=$artifact
fi
echo "Submitting $artifact; result: $evidence/result.json"
xcrun notarytool submit "$upload" --keychain-profile "$profile" --wait --output-format json > "$evidence/result.json"
"$python" - "$evidence/result.json" <<'PY'
import json, sys
from pathlib import Path
path = Path(sys.argv[1])
result = json.loads(path.read_text())
if result.get('status') != 'Accepted':
    raise SystemExit('Notarization was not Accepted; no ticket attached. Inspect ' + str(path))
PY
xcrun stapler staple "$artifact"
xcrun stapler validate "$artifact"
"$python" - "$artifact" "$evidence/artifact.json" <<'PY'
import hashlib, json, sys
from pathlib import Path
artifact = Path(sys.argv[1]).resolve()
result = {'artifact': str(artifact), 'notarization': 'Accepted', 'stapled': True}
if artifact.is_file():
    with artifact.open('rb') as stream:
        result.update(bytes=artifact.stat().st_size, sha256=hashlib.file_digest(stream, 'sha256').hexdigest())
Path(sys.argv[2]).write_text(json.dumps(result, indent=2) + '\n')
PY
echo "Accepted and stapled: $artifact"
echo "Evidence: $evidence"
