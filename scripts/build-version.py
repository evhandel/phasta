#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Версия и номер сборки для build-macos.sh.

Источник — packaging/macos/version.json под Git:
  version          — маркетинговая версия (CFBundleShortVersionString) по умолчанию;
  last_store_build — последний номер (CFBundleVersion), использованный для пакета,
                     предназначенного к загрузке в App Store Connect.

resolve печатает «ВЕРСИЯ НОМЕР»: без --build-number берётся last_store_build + 1.
Для магазинного пакета (--store) номер обязан быть больше записанного, а версия —
не ниже записанной. record вызывается только после успешной сборки и проверки
подписи .pkg и записывает версию и номер; локальные сборки файл не меняют.

profile-kind определяет тип provisioning-профиля (`security cms -D`): с ключом
ProvisionedDevices — development (запускается на зарегистрированных Mac), с
ProvisionsAllDevices — developer-id, иначе — store (Mac App Store). resolve с
--profile-kind store включает магазинные проверки номера сам и требует --store
(сборка .pkg через --installer-identity); --store с другим профилем — ошибка.
Apple для macOS требует увеличивать номер сборки перед каждой поставкой, поэтому
номер растёт сквозным целым числом независимо от версии.
"""
import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile

DEFAULT_FILE = Path(__file__).resolve().parents[1] / 'packaging/macos/version.json'
VERSION = re.compile(r'(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,2}')
BUILD = re.compile(r'[1-9][0-9]*')


def version_key(value):
    parts = [int(part) for part in value.split('.')]
    return tuple(parts + [0] * (3 - len(parts)))


def check_version(value):
    if not isinstance(value, str) or not VERSION.fullmatch(value):
        raise ValueError(f'Версия должна состоять из 1–3 целых через точку (например 0.3.3), получено {value!r}')
    return value


def check_build(value):
    text = str(value)
    if isinstance(value, bool) or not BUILD.fullmatch(text):
        raise ValueError(f'Номер сборки должен быть целым числом больше нуля, получено {value!r}')
    return int(text)


def load(path):
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    if not isinstance(data, dict) or set(data) != {'version', 'last_store_build'}:
        raise ValueError(f'{path}: ожидались ровно поля version и last_store_build')
    return check_version(data['version']), check_build(data['last_store_build'])


PROFILE_KINDS = ('development', 'developer-id', 'store')


def profile_kind(decoded):
    """Тип профиля по расшифрованному plist."""
    if not isinstance(decoded, dict):
        raise ValueError('Provisioning profile: ожидался plist-словарь')
    if 'ProvisionedDevices' in decoded:
        return 'development'
    if decoded.get('ProvisionsAllDevices'):
        return 'developer-id'
    return 'store'


def read_profile(path):
    """Расшифровать .provisionprofile (CMS) без обращения к сертификатам и Keychain."""
    if not Path(path).is_file():
        raise ValueError(f'Provisioning profile не найден: {path}')
    result = subprocess.run(['security', 'cms', '-D', '-i', str(path)], capture_output=True, check=False)
    if result.returncode != 0:
        raise ValueError(f'Не удалось расшифровать provisioning profile {path}')
    try:
        return plistlib.loads(result.stdout)
    except Exception as exc:
        raise ValueError(f'Provisioning profile {path}: не plist ({exc})') from None


def check_profile(kind, store):
    """Магазинный профиль ↔ магазинный пакет: иначе сборка без проверки номера или бесполезная."""
    if kind is None:
        return
    if kind not in PROFILE_KINDS:
        raise ValueError(f'Неизвестный тип профиля {kind!r}')
    if kind == 'store' and not store:
        raise ValueError('Профиль Mac App Store: такая сборка не запускается локально и загружается только пакетом .pkg; '
                         'добавьте --installer-identity (для проверки на этом Mac — dev-профиль)')
    if store and kind != 'store':
        raise ValueError(f'--installer-identity требует профиль Mac App Store, а этот профиль — {kind}')


def resolve(path, version=None, build=None, store=False, kind=None):
    check_profile(kind, store)
    store = store or kind == 'store'
    recorded_version, last = load(path)
    version = check_version(version) if version is not None else recorded_version
    build = check_build(build) if build is not None else last + 1
    if store:
        if build <= last:
            raise ValueError(f'Номер сборки {build} не больше последнего загруженного {last}; App Store Connect его не примет')
        if version_key(version) < version_key(recorded_version):
            raise ValueError(f'Версия {version} ниже записанной {recorded_version}')
    return version, build


def record(path, version, build):
    version, build = resolve(path, version, build, store=True)
    path = Path(path)
    payload = json.dumps({'version': version, 'last_store_build': build}, indent=2) + '\n'
    with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=path.parent, delete=False) as stream:
        stream.write(payload)
    os.chmod(stream.name, 0o644)
    os.replace(stream.name, path)
    return version, build


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('command', choices=('resolve', 'record', 'profile-kind'))
    parser.add_argument('--file', default=str(DEFAULT_FILE))
    parser.add_argument('--version')
    parser.add_argument('--build-number')
    parser.add_argument('--store', action='store_true', help='пакет для загрузки в App Store Connect')
    parser.add_argument('--profile', help='profile-kind: путь к .provisionprofile')
    parser.add_argument('--profile-kind', choices=PROFILE_KINDS, help='resolve: тип профиля из profile-kind')
    args = parser.parse_args(argv)
    try:
        if args.command == 'profile-kind':
            if not args.profile:
                raise ValueError('profile-kind требует --profile')
            print(profile_kind(read_profile(args.profile)))
            return 0
        if args.command == 'record':
            if args.version is None or args.build_number is None:
                raise ValueError('record требует --version и --build-number')
            version, build = record(args.file, args.version, args.build_number)
        else:
            version, build = resolve(args.file, args.version, args.build_number, args.store, args.profile_kind)
            _, last = load(args.file)
            if not (args.store or args.profile_kind == 'store') and build <= last:
                print(f'Внимание: номер {build} не больше последнего загруженного {last}; такую сборку нельзя загрузить.', file=sys.stderr)
    except (OSError, ValueError) as exc:
        print(exc, file=sys.stderr)
        return 1
    print(version, build)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
