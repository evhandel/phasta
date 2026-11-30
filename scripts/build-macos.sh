#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_dir"
sandbox_audit=0
profile=
identity=
installer_identity=
app_version=
build_number=
usage='Usage: build-macos.sh [--arch arm64] [--version X.Y.Z] [--build-number N] [--sandbox-audit | --profile path.provisionprofile --identity name [--installer-identity name]]'
while [ "$#" -gt 0 ]; do
  case "$1" in
    --arch) test "${2:-}" = arm64 || { echo 'Only arm64 is supported.' >&2; exit 1; }; shift 2 ;;
    --sandbox-audit) sandbox_audit=1; shift ;;
    --profile) profile=${2:?}; shift 2 ;;
    --identity) identity=${2:?}; shift 2 ;;
    --installer-identity) installer_identity=${2:?}; shift 2 ;;
    --version) app_version=${2:?}; shift 2 ;;
    --build-number) build_number=${2:?}; shift 2 ;;
    *) echo "$usage" >&2; exit 1 ;;
  esac
done
# Подписанная сборка с профилем (dev или Mac App Store) не заменяет рабочий dist/Phasta.app:
# у неё Sandbox и отдельный контейнер библиотеки.
if [ -n "$profile$identity$installer_identity" ]; then
  test "$sandbox_audit" = 0 && test -f "$profile" && test -n "$identity" || { echo "$usage" >&2; exit 1; }
fi
if [ -d /Applications/Xcode.app/Contents/Developer ]; then export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"; fi
python="$project_dir/.venv-build/bin/python"
test -x "$python"
# Версия и номер сборки: packaging/macos/version.json, см. scripts/build-version.py.
# Без --build-number — последний загруженный + 1. Магазинный пакет (--installer-identity)
# проверяется до долгой сборки, а номер записывается только после проверки подписи .pkg.
# Режим задаёт и тип профиля (ProvisionedDevices → development): магазинный профиль
# включает проверки номера и требует --installer-identity, а --installer-identity
# с dev-профилем — отказ.
profile_kind=
if [ -n "$profile" ]; then profile_kind=$("$python" scripts/build-version.py profile-kind --profile "$profile"); fi
set -- resolve
if [ -n "$app_version" ]; then set -- "$@" --version "$app_version"; fi
if [ -n "$build_number" ]; then set -- "$@" --build-number "$build_number"; fi
if [ -n "$installer_identity" ]; then set -- "$@" --store; fi
if [ -n "$profile_kind" ]; then set -- "$@" --profile-kind "$profile_kind"; fi
resolved=$("$python" scripts/build-version.py "$@")
app_version=${resolved% *}
build_number=${resolved#* }
echo "Phasta $app_version ($build_number)"
plutil -lint packaging/macos/PrivacyInfo.xcprivacy
"$python" -m pip check
"$python" -m unittest discover -s tests -p 'test_*.py'
node --test tests/test_*.js
./scripts/test-wifi-setup.sh
mkdir -p .cache/swift-modules
export PYINSTALLER_CONFIG_DIR="$project_dir/.cache/pyinstaller"
# Публичные флаги сообщества по умолчанию (вход через Apple, ASWebAuthenticationSession);
# LAPSCOPE_COMMUNITY_CONFIG может указать другой файл. Секретов там быть не может — allowlist.
export LAPSCOPE_COMMUNITY_CONFIG="${LAPSCOPE_COMMUNITY_CONFIG:-$project_dir/packaging/macos/community-public.json}"
# Give PyInstaller the final icon from the beginning: Finder must never cache
# the generic Python icon while the native application bundle is assembled.
xcrun swiftc -module-cache-path "$project_dir/.cache/swift-modules" -framework AppKit scripts/make-app-icon.swift -o build/make-app-icon
build/make-app-icon build/Phasta.iconset
iconutil -c icns build/Phasta.iconset -o build/Phasta.icns
"$python" -m PyInstaller --clean --noconfirm packaging/macos/backend.spec
# Assemble and sign a new bundle before publishing it. A running PyInstaller
# backend still reads modules from the executable at its original path.
release_prefix=release
if [ "$sandbox_audit" = 1 ]; then release_prefix=sandbox-audit; fi
if [ -n "$profile" ]; then release_prefix=signed; fi
release_dir=$(mktemp -d "$project_dir/dist/$release_prefix.XXXXXX")
app_dir="$release_dir/Phasta.app"
ditto dist/PhastaRuntime.app "$app_dir"
xcrun swiftc -swift-version 5 -target arm64-apple-macosx14.0 -module-cache-path "$project_dir/.cache/swift-modules" \
  -framework AppKit -framework WebKit -framework Security -framework AuthenticationServices -framework CoreWLAN -framework CoreLocation -framework Network macos/Phasta/App.swift macos/Phasta/AppleSignIn.swift macos/Phasta/AppPaths.swift macos/Phasta/Diagnostics.swift macos/Phasta/KeychainStore.swift macos/Phasta/WiFiSetup.swift macos/Phasta/LocalNetworkProbe.swift -o "$app_dir/Contents/MacOS/Phasta"
"$python" - "$app_dir/Contents/Info.plist" "$sandbox_audit" "$app_version" "$build_number" <<'PY'
import json, plistlib, sys
from pathlib import Path
identity = json.load(open('packaging/macos/identity.json'))
# Английский — основной язык (Info.plist и интерфейс по умолчанию); русские тексты
# системных запросов — в ru.lproj для macOS на русском.
usage = {
 'en': {'NSLocalNetworkUsageDescription': 'Phasta finds MyChron on your local Wi-Fi network and downloads the recordings you choose for analysis.',
        'NSLocationUsageDescription': 'Phasta uses location access to show Wi-Fi network names and connect to the MyChron network. Your coordinates are never requested.',
        'NSLocationWhenInUseUsageDescription': 'Phasta uses location access to show Wi-Fi network names and connect to the MyChron network. Your coordinates are never requested.'},
 'ru': {'NSLocalNetworkUsageDescription': 'Phasta ищет MyChron в локальной Wi-Fi сети и скачивает выбранные записи для анализа.',
        'NSLocationUsageDescription': 'Phasta использует доступ к геолокации для отображения имён Wi-Fi сетей и подключения к сети MyChron. Координаты не запрашиваются.',
        'NSLocationWhenInUseUsageDescription': 'Phasta использует доступ к геолокации для отображения имён Wi-Fi сетей и подключения к сети MyChron. Координаты не запрашиваются.'},
}
plist = {
 'CFBundleIdentifier': identity['bundle_id'], 'CFBundleName': 'Phasta',
 'CFBundleDisplayName': 'Phasta', 'CFBundleExecutable': 'Phasta', 'CFBundlePackageType': 'APPL',
 'CFBundleShortVersionString': sys.argv[3], 'CFBundleVersion': sys.argv[4], 'CFBundleIconFile': 'Phasta.icns',
 'CFBundleDevelopmentRegion': 'en', 'CFBundleLocalizations': ['en', 'ru'],
 'LSMinimumSystemVersion': '14.0', 'NSHighResolutionCapable': True,
 'LSApplicationCategoryType': 'public.app-category.sports',
 'NSHumanReadableCopyright': 'Phasta contributors. GPL-3.0-or-later.',
 **usage['en'],
 'NSAppTransportSecurity': {'NSAllowsLocalNetworking': True},
 'CFBundleDocumentTypes': [{'CFBundleTypeName': 'MyChron recording', 'CFBundleTypeRole': 'Viewer',
                           'LSHandlerRank': 'Alternate', 'CFBundleTypeExtensions': ['xrz', 'hrz', 'xrk']}],
}
if sys.argv[2] == '1':
    plist['CFBundleIdentifier'] = identity['sandbox_audit_bundle_id']
    plist['CFBundleDisplayName'] = 'Phasta Sandbox Audit'
with open(sys.argv[1], 'wb') as f: plistlib.dump(plist, f)
resources = Path(sys.argv[1]).parent / 'Resources'
for code, strings in usage.items():
    (resources / f'{code}.lproj').mkdir(exist_ok=True)
    with open(resources / f'{code}.lproj/InfoPlist.strings', 'wb') as f: plistlib.dump(strings, f, fmt=plistlib.FMT_BINARY)
PY
# Privacy manifest приложения macOS — в Contents/Resources (до подписи, чтобы попал в печать).
cp packaging/macos/PrivacyInfo.xcprivacy "$app_dir/Contents/Resources/PrivacyInfo.xcprivacy"
plutil -lint "$app_dir/Contents/Resources/PrivacyInfo.xcprivacy"
"$python" scripts/verify-macos-licenses.py --app "$app_dir" --write
# Состав бандла до подписи (во всех режимах): нет записей, баз, tests/cloud, секретов,
# личных путей; ключ ArcGIS — только в Resources/arcgis.json. Вывод без значений.
"$python" scripts/check-bundle-contents.py --app "$app_dir"
if [ "$sandbox_audit" = 1 ]; then
  ./scripts/sign-macos.sh --app "$app_dir" --sandbox-audit
  "$python" scripts/verify-macos-licenses.py --app "$app_dir" --report "$release_dir/license-verification.json"
  echo "Built isolated Sandbox audit: $app_dir"
  echo 'Launch the native app to test inherited backend rights; do not launch the helper directly.'
  exit 0
fi
if [ -n "$profile" ]; then
  ./scripts/sign-macos.sh --app "$app_dir" --identity "$identity" --profile "$profile"
  "$python" scripts/verify-macos-licenses.py --app "$app_dir" --report "$release_dir/license-verification.json"
  # Магазинный профиль не запускается локально; dev-профиль — только на зарегистрированных Mac.
  if [ "$profile_kind" = development ]; then
    "$app_dir/Contents/MacOS/Phasta" --self-test
  fi
  if [ -n "$installer_identity" ]; then
    productbuild --component "$app_dir" /Applications --sign "$installer_identity" "$release_dir/Phasta.pkg"
    pkgutil --check-signature "$release_dir/Phasta.pkg"
    "$python" scripts/build-version.py record --version "$app_version" --build-number "$build_number" >/dev/null
    echo "Built Mac App Store package $app_version ($build_number): $release_dir/Phasta.pkg"
    echo "Recorded build $build_number in packaging/macos/version.json; commit it with the release sources."
  fi
  echo "Built signed app (not published as dist/Phasta.app): $app_dir"
  exit 0
fi
./scripts/sign-macos.sh --app "$app_dir"
"$python" scripts/verify-macos-licenses.py --app "$app_dir" --report "$release_dir/license-verification.json"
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
echo "Built Phasta $app_version ($build_number): $project_dir/dist/Phasta.app"
