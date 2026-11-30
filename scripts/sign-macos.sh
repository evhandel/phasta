#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
set -eu
usage='Usage: sign-macos.sh --app path.app [--identity identity [--profile path.provisionprofile] | --sandbox-audit]'
test "${1:-}" = --app && test -d "${2:-}" || { echo "$usage" >&2; exit 1; }
app_dir=$2; shift 2
identity=-
profile=
sandbox_audit=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --identity) identity=${2:?}; shift 2 ;;
    --profile) profile=${2:?}; shift 2 ;;
    --sandbox-audit) sandbox_audit=1; shift ;;
    *) echo "$usage" >&2; exit 1 ;;
  esac
done
if [ "$sandbox_audit" = 1 ]; then test "$identity" = - && test -z "$profile" || { echo 'Sandbox audit is ad-hoc only.' >&2; exit 1; }; fi
if [ -n "$profile" ]; then test "$identity" != - && test -f "$profile" || { echo 'Profile signing needs --identity and an existing profile.' >&2; exit 1; }; fi
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
"$project_dir/.venv-build/bin/python" - "$app_dir" "$identity" "$sandbox_audit" "$project_dir" "$profile" <<'PY'
from pathlib import Path
import hashlib, json, plistlib, shutil, subprocess, sys, tempfile
app, identity = Path(sys.argv[1]).resolve(), sys.argv[2]
sandbox_audit = sys.argv[3] == '1'
entitlements = Path(sys.argv[4]) / 'packaging/macos'
profile = Path(sys.argv[5]).resolve() if sys.argv[5] else None
with (app / 'Contents/Info.plist').open('rb') as stream:
    bundle_id = plistlib.load(stream)['CFBundleIdentifier']
if sandbox_audit:
    if bundle_id != json.loads((entitlements / 'identity.json').read_text())['sandbox_audit_bundle_id']:
        raise SystemExit('Sandbox audit signing requires the isolated audit Bundle ID')
app_rights = helper_rights = None
if sandbox_audit:
    app_rights, helper_rights = entitlements / 'sandbox-audit-app.plist', entitlements / 'sandbox-audit-child.plist'
if profile:
    # Store/dev signing: the same Sandbox entitlements verified in the audit, plus
    # application-identifier and team from the profile (data protection keychain, Sign in with Apple).
    decoded = plistlib.loads(subprocess.run(['security', 'cms', '-D', '-i', str(profile)],
                                            check=True, capture_output=True).stdout)
    team = decoded['TeamIdentifier'][0]
    granted = decoded['Entitlements']
    if granted.get('com.apple.application-identifier') != f'{team}.{bundle_id}':
        raise SystemExit(f'Profile is for {granted.get("com.apple.application-identifier")}, bundle is {team}.{bundle_id}')
    found = subprocess.run(['security', 'find-certificate', '-a', '-c', identity, '-Z'], capture_output=True, text=True).stdout
    hashes = {line.split()[-1].upper() for line in found.splitlines() if line.startswith('SHA-1 hash:')}
    if len(identity) == 40 and all(c in '0123456789abcdefABCDEF' for c in identity):
        hashes.add(identity.upper())
    allowed = {hashlib.sha1(der).hexdigest().upper() for der in decoded['DeveloperCertificates']}
    if not hashes & allowed:
        raise SystemExit(f'Certificate "{identity}" is not in profile "{decoded["Name"]}"')
    rights = plistlib.loads((entitlements / 'sandbox-audit-app.plist').read_bytes())
    rights.update({'com.apple.application-identifier': f'{team}.{bundle_id}',
                   'com.apple.developer.team-identifier': team})
    # Native "Sign in with Apple" (AppleSignIn.swift): the entitlement is taken from the profile, otherwise the shell
    # falls back to web sign-in via ASWebAuthenticationSession.
    if granted.get('com.apple.developer.applesignin'):
        rights['com.apple.developer.applesignin'] = granted['com.apple.developer.applesignin']
    work = Path(tempfile.mkdtemp(prefix='phasta-entitlements.'))
    app_rights = work / 'app.plist'
    app_rights.write_bytes(plistlib.dumps(rights))
    helper_rights = entitlements / 'sandbox-audit-child.plist'
    shutil.copyfile(profile, app / 'Contents/embedded.provisionprofile')
flags = ['--force', '--sign', identity]
# Developer ID requires hardened runtime and timestamp; for a profile Apple re-signs
# the store build itself, and the dev build is verified locally.
if identity != '-' and not profile: flags += ['--timestamp', '--options', 'runtime']
magic = {b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca'}
for path in sorted(app.rglob('*'), key=lambda p: len(p.parts), reverse=True):
    if not path.is_file() or path.is_symlink(): continue
    with path.open('rb') as f: header = f.read(4)
    if header in magic:
        extra = []
        if helper_rights and path == app / 'Contents/MacOS/phasta-backend':
            extra = ['--entitlements', str(helper_rights)]
        subprocess.run(['codesign', *flags, *extra, '--identifier', bundle_id + '.' + path.name.replace('.', '-'), str(path)], check=True)
for path in sorted(app.rglob('*.framework'), key=lambda p: len(p.parts), reverse=True):
    if not path.is_symlink(): subprocess.run(['codesign', *flags, str(path)], check=True)
extra = ['--entitlements', str(app_rights)] if app_rights else []
subprocess.run(['codesign', *flags, *extra, str(app)], check=True)
subprocess.run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True)
if profile: shutil.rmtree(work)
PY
