#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Проверка, что в Phasta.app нет пользовательских записей, секретов и лишних файлов.

Сканирует все файлы бандла (Resources, web/, Frameworks, MacOS), а также
содержимое архивов: встроенный PKG/PYZ PyInstaller в backend, base_library.zip,
прочие zip и gz. Ищет:

- записи и базы (*.xrz/*.hrz/*.xrk/*.drk, *.parquet, *.sqlite/*.db; кроме файлов
  демо-сессии, перечисленных в Contents/Resources/demo/demo.json), локальные
  конфигурации (.env, *.local.json, races.json), ключи и профили;
- каталоги runs/, reports/, analysis/, tests/, cloud/, .git, __pycache__, .cache,
  а в PYZ — модули облака, тестов и сценариев сборки;
- шаблоны секретов (приватный ключ, AWS, JWT, токены GitHub/Slack/Google, Stripe),
  ключ ArcGIS вне механизма сборки, личные пути /Users/<имя> и путь проекта;
- в собственном коде и ресурсах приложения — e-mail (кроме контакта поддержки из
  app_core/support.py) и строковые присваивания паролей/токенов.

Ключ ArcGIS разрешён только механизмом backend.spec: файл Contents/Resources/arcgis.json
с единственным полем arcgis_api_key. Его значение берётся из бандла лишь затем, чтобы
убедиться, что оно не встречается ни в одном другом файле или модуле. Публичная
конфигурация сообщества (community-public.json) проверяется тем же allowlist,
что и при сборке (app_core/community_config.py).

Вывод содержит только правило и место находки, без найденных значений.
Код возврата 1 при любой находке или нечитаемом архиве PyInstaller.
"""
import argparse
import ast
import gzip
import io
import json
import marshal
import os
from pathlib import Path
import re
import runpy
import struct
import sys
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]

FORBIDDEN_SUFFIXES = {
    # Записи MyChron и производные данные библиотеки.
    '.xrz', '.hrz', '.xrk', '.drk', '.parquet',
    # Базы и их журналы.
    '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm', '.sqlite-wal', '.sqlite-shm',
    # Ключи, сертификаты с ключом, профили, переменные окружения.
    '.key', '.p12', '.p8', '.pfx', '.mobileprovision', '.provisionprofile', '.env',
    # Журналы и остатки редактирования.
    '.log', '.orig', '.bak', '.swp',
}
FORBIDDEN_NAMES = {
    '.env', 'production.env', 'races.json', 'wifi-before.txt', '.DS_Store', '.netrc',
    'id_rsa', 'id_ecdsa', 'id_ed25519', 'credentials.json', 'library.sqlite',
}
FORBIDDEN_DIRS = {
    'runs', 'reports', 'analysis', 'tests', 'test', 'cloud', '.git', '__pycache__',
    '.cache', '.venv', '.venv-build', '.pytest_cache', 'sample_data', 'node_modules',
}
# Верхний уровень модулей PYZ, которым нечего делать в клиенте.
FORBIDDEN_MODULES = {'cloud', 'tests', 'test', 'scripts', 'conftest'}
# Пути, разрешённые несмотря на общие правила.
ALLOWED_PATHS = {'Contents/embedded.provisionprofile'}
# Демо-сессия (app_core/demo_session.py) — единственные запись и анализ, которые сборка
# кладёт намеренно. Разрешены ровно файлы из её demo.json, и SHA-256 записи должен совпасть;
# любая другая XRZ/HRZ/XRK/parquet в бандле остаётся находкой.
DEMO_ROOT = 'Contents/Resources/demo/'
DEMO_MANIFEST = DEMO_ROOT + 'demo.json'
ARCGIS_PATH = 'Contents/Resources/arcgis.json'
COMMUNITY_PATH = 'Contents/Resources/community-public.json'
# Пути сборочных машин в сторонних колёсах (GitHub Actions), а не личные каталоги.
ALLOWED_USERS = {b'runner', b'Shared'}

# Каждый шаблон начинается с литерала: так re быстро проходит ~200 МБ. Границ слова нет
# намеренно: в marshal-коде PYZ перед строкой стоит байт длины, который может быть буквой.
# На сборке 24.11.2026 ложных срабатываний нет. Значения совпадений никогда не печатаются.
SECRET_PATTERNS = [
    ('приватный ключ', rb'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----'),
    *[('ключ AWS', prefix + rb'[0-9A-Z]{16}') for prefix in (rb'AKIA', rb'ASIA')],
    *[('ключ Stripe', prefix + rb'[0-9A-Za-z]{16,}') for prefix in (rb'sk_live_', rb'sk_test_', rb'rk_live_', rb'rk_test_')],
    ('JWT', rb'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'),
    *[('токен GitHub', prefix + rb'_[A-Za-z0-9]{36}') for prefix in (rb'ghp', rb'gho', rb'ghu', rb'ghs', rb'ghr')],
    ('токен GitHub', rb'github_pat_[A-Za-z0-9_]{40,}'),
    ('ключ Google API', rb'AIza[0-9A-Za-z_-]{35}'),
    ('токен Slack', rb'xox[abprs]-[A-Za-z0-9-]{10,}'),
    ('ключ ArcGIS вне arcgis.json', rb'AAP[KTE][A-Za-z0-9_.-]{16,}'),
]
SECRET_RES = [(name, re.compile(pattern)) for name, pattern in SECRET_PATTERNS]
USERS_RE = re.compile(rb'/Users/([A-Za-z0-9._-]+)/')
EMAIL_RE = re.compile(rb'(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.([A-Za-z]{2,})')
NOT_EMAIL_TLDS = {b'png', b'jpg', b'jpeg', b'gif', b'svg', b'webp', b'pdf', b'js', b'css', b'json', b'html', b'ttf'}
ASSIGNMENT_RE = re.compile(
    rb'(?i)(?:client[_-]?secret|refresh[_-]?token|access[_-]?token|api[_-]?key|password|passwd|secret[_-]?key|private[_-]?key)'
    rb'["\']?\s*[:=]\s*["\'][^"\'\s]{12,}["\']')

PKG_MAGIC = b'MEI\014\013\012\013\016'
PKG_COOKIE = '!8sIIII64s'
PKG_ENTRY = '!IIIIBc'
PYZ_MAGIC = b'PYZ\0'
ZIP_SUFFIXES = {'.zip', '.npz', '.whl', '.egg', '.jar'}
MAX_NESTED = 256 * 1024 * 1024


class ArchiveError(Exception):
    pass


def support_email(project_root):
    """SUPPORT_EMAIL из app_core/support.py без импорта модуля."""
    try:
        tree = ast.parse((project_root / 'app_core/support.py').read_text(encoding='utf-8'))
    except OSError:
        return ''
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(getattr(t, 'id', None) == 'SUPPORT_EMAIL' for t in node.targets):
            if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                return node.value.value
    return ''


def project_modules(project_root):
    """Имена собственных модулей верхнего уровня (их код проверяется строже)."""
    names = {'backend_entry'}
    for path in project_root.iterdir():
        if path.suffix == '.py':
            names.add(path.stem)
        elif (path / '__init__.py').is_file():
            names.add(path.name)
    return names - FORBIDDEN_MODULES


def read_pkg(data):
    """Записи CArchive PyInstaller: {имя: (тип, байты)}; PYZ раскрывается отдельно."""
    cookie_at = data.rfind(PKG_MAGIC)
    if cookie_at < 0 or cookie_at + struct.calcsize(PKG_COOKIE) > len(data):
        raise ArchiveError('нет заголовка PKG')
    _, length, toc_offset, toc_length, _, pylib = struct.unpack_from(PKG_COOKIE, data, cookie_at)
    start = cookie_at + struct.calcsize(PKG_COOKIE) - length
    if not pylib.rstrip(b'\0') or start < 0 or start + toc_offset + toc_length > len(data):
        raise ArchiveError('повреждённый заголовок PKG')
    toc, position, entries = data[start + toc_offset:start + toc_offset + toc_length], 0, {}
    header = struct.calcsize(PKG_ENTRY)
    while position < len(toc):
        size, offset, stored, _, compressed, kind = struct.unpack_from(PKG_ENTRY, toc, position)
        if size < header:
            raise ArchiveError('повреждённый каталог PKG')
        name = toc[position + header:position + size].rstrip(b'\0').decode('utf-8', 'replace')
        position += size
        if kind == b'o':
            continue
        if start + offset + stored > len(data):
            raise ArchiveError('запись PKG за пределами файла')
        payload = data[start + offset:start + offset + stored]
        if compressed:
            payload = zlib.decompress(payload)
        entries[name] = (kind.decode('ascii', 'replace'), payload)
    return entries


def read_pyz(data):
    """Модули PYZ: {имя: распакованный marshal-код}."""
    if not data.startswith(PYZ_MAGIC) or len(data) < 12:
        raise ArchiveError('нет заголовка PYZ')
    (toc_offset,) = struct.unpack_from('!i', data, 8)
    try:
        toc = dict(marshal.loads(data[toc_offset:]))
    except (ValueError, TypeError, EOFError) as error:
        raise ArchiveError('нечитаемый каталог PYZ') from error
    modules = {}
    for name, (kind, offset, length) in toc.items():
        if kind == 3:  # пространство имён без кода
            modules[name] = b''
            continue
        modules[name] = zlib.decompress(data[offset:offset + length])
    return modules


class Checker:
    def __init__(self, app, project_root=ROOT, home=None):
        self.app = Path(app)
        self.real_app = os.path.realpath(self.app)
        self.project_root = Path(project_root).resolve()
        self.findings = []
        self.files = self.entries = 0
        self.support_email = support_email(self.project_root).encode()
        self.own_modules = project_modules(self.project_root)
        self.arcgis_key = b''
        self.personal = [value for value in {str(self.project_root).encode(), str(Path(home or Path.home())).encode()}
                         if len(value) > 1]
        self.demo_paths = set()

    def check_demo(self):
        """Разрешить файлы демо-пакета, только если запись совпадает с его манифестом."""
        path = self.app / DEMO_MANIFEST
        if not path.is_file():
            return
        try:
            manifest = json.loads(path.read_text(encoding='utf-8'))
            recording, files, sha = manifest['recording'], manifest['files'], manifest['sha256']
            names = [recording, *('prepared/' + name for name in files)]
            if not all(isinstance(name, str) and '..' not in name.split('/') for name in names):
                raise ValueError
            import hashlib
            if hashlib.sha256((self.app / DEMO_ROOT / recording).read_bytes()).hexdigest() != sha:
                self.add('демо-запись не совпадает с demo.json', DEMO_ROOT + recording)
                return
        except (OSError, ValueError, KeyError, TypeError):
            self.add('некорректный demo.json', DEMO_MANIFEST)
            return
        self.demo_paths = {DEMO_ROOT + name for name in names}

    def add(self, rule, where):
        self.findings.append((rule, where))

    def check_path(self, relative, where=None, is_dir=False, parents=True):
        """Имя файла/каталога. На диске каталоги проверяются сами (parents=False),
        чтобы не повторять находку для каждого вложенного файла; в архиве — по пути."""
        if relative in ALLOWED_PATHS or relative in self.demo_paths:
            return
        parts = [part for part in relative.split('/') if part]
        where = where or relative
        if is_dir:
            candidates = parts if parents else parts[-1:]
        else:
            candidates = parts[:-1] if parents else ()
        for part in candidates:
            if part in FORBIDDEN_DIRS or part.startswith('.venv'):
                self.add(f'запрещённый каталог {part}/', where)
                return
        if is_dir or not parts:
            return
        name = parts[-1]
        lower = name.lower()
        if (name in FORBIDDEN_NAMES or lower.endswith('.local.json') or lower.startswith('.env.')
                or Path(lower).suffix in FORBIDDEN_SUFFIXES or lower.endswith(('.db-wal', '.db-shm', '.sqlite-wal', '.sqlite-shm'))):
            self.add('запрещённый файл', where)
        elif name == 'arcgis.json' and relative != ARCGIS_PATH:
            self.add('arcgis.json вне Contents/Resources', where)
        elif name == 'community-public.json' and relative != COMMUNITY_PATH:
            self.add('community-public.json вне Contents/Resources', where)

    def check_module(self, name, where):
        parts = name.split('.')
        if parts[0] in FORBIDDEN_MODULES or any(part in ('tests', 'test') for part in parts[1:]):
            self.add('запрещённый модуль', where)

    def scan(self, data, where, own):
        """Содержимое: секреты везде, e-mail и присваивания — только в своём коде."""
        self.entries += 1
        for rule, pattern in SECRET_RES:
            if pattern.search(data):
                self.add(rule, where)
        if self.arcgis_key and self.arcgis_key in data:
            self.add('значение ключа ArcGIS вне arcgis.json', where)
        for match in USERS_RE.finditer(data):
            if match.group(1) not in ALLOWED_USERS:
                self.add('личный путь /Users/<имя>', where)
                break
        for value in self.personal:
            if value in data:
                self.add('путь проекта или домашнего каталога сборщика', where)
                break
        if not own:
            return
        # Разрешённый адрес вырезается заранее: в marshal за строкой может идти байт-буква.
        if self.support_email:
            data = data.replace(self.support_email, b' ')
        for match in EMAIL_RE.finditer(data):
            if match.group(1).lower() not in NOT_EMAIL_TLDS:
                self.add('e-mail (кроме контакта поддержки)', where)
        if ASSIGNMENT_RE.search(data):
            self.add('строковое значение пароля/токена/ключа', where)

    def own_file(self, relative):
        return (relative.startswith(('Contents/Resources/web/', 'Contents/MacOS/Phasta'))
                or relative in (ARCGIS_PATH, COMMUNITY_PATH, 'Contents/Info.plist', 'Contents/Resources/PrivacyInfo.xcprivacy')
                or re.fullmatch(r'Contents/Resources/[^/]+\.lproj/.*', relative) is not None)

    def check_config(self):
        arcgis = self.app / ARCGIS_PATH
        if arcgis.is_file():
            try:
                value = json.loads(arcgis.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                value = None
            if not (isinstance(value, dict) and set(value) == {'arcgis_api_key'} and isinstance(value['arcgis_api_key'], str)):
                self.add('arcgis.json не по механизму backend.spec (только строка arcgis_api_key)', ARCGIS_PATH)
            else:
                self.arcgis_key = value['arcgis_api_key'].strip().encode()
        community = self.app / COMMUNITY_PATH
        if community.is_file():
            validate = runpy.run_path(str(self.project_root / 'app_core/community_config.py'))['validate_public_config']
            try:
                validate(json.loads(community.read_text(encoding='utf-8')))
            except (OSError, ValueError):
                self.add('community-public.json не проходит allowlist публичных полей', COMMUNITY_PATH)

    def scan_archive(self, relative, data):
        suffix = Path(relative).suffix.lower()
        if suffix in ZIP_SUFFIXES and zipfile.is_zipfile(io.BytesIO(data)):
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for info in archive.infolist():
                    where = f'{relative}!{info.filename}'
                    self.check_path(info.filename, where, info.is_dir())
                    if not info.is_dir() and info.file_size <= MAX_NESTED:
                        self.scan(archive.read(info), where, False)
            return
        if suffix == '.gz':
            try:
                self.scan(gzip.decompress(data), relative + '!gunzip', False)
            except (OSError, EOFError, zlib.error):
                self.add('нечитаемый gz', relative)
            return
        if PKG_MAGIC not in data:
            return
        try:
            entries = read_pkg(data)
        except (ArchiveError, struct.error, zlib.error, UnicodeError):
            # Сам загрузчик PyInstaller содержит сигнатуру; без PKG это не архив,
            # но исполняемый файл приложения обязан читаться полностью.
            if relative.startswith('Contents/MacOS/'):
                self.add('нечитаемый архив PyInstaller', relative)
            return
        for name, (kind, payload) in entries.items():
            where = f'{relative}!{name}'
            if kind == 'z':
                try:
                    modules = read_pyz(payload)
                except (ArchiveError, zlib.error, KeyError, IndexError, ValueError):
                    self.add('нечитаемый PYZ', where)
                    continue
                for module, code in modules.items():
                    module_where = f'{where}!{module}'
                    self.check_module(module, module_where)
                    self.scan(code, module_where, module.split('.')[0] in self.own_modules)
                continue
            if kind in ('m', 'M', 's'):
                self.check_module(name, where)
            else:
                self.check_path(name, where)
            self.scan(payload, where, name in self.own_modules)

    def run(self):
        if not (self.app / 'Contents').is_dir():
            self.add('не найден бандл приложения', str(self.app))
            return self.findings
        self.check_config()
        self.check_demo()
        self.allowed_targets = {os.path.realpath(self.app / path) for path in (ARCGIS_PATH, COMMUNITY_PATH)}
        for directory, dirnames, filenames in os.walk(self.app):
            dirnames.sort()
            for name in sorted(dirnames + filenames):
                path = Path(directory) / name
                relative = path.relative_to(self.app).as_posix()
                if path.is_symlink():
                    target = os.path.realpath(path)
                    if os.path.commonpath([target, self.real_app]) != self.real_app:
                        self.add('символическая ссылка за пределы бандла', relative)
                    # PyInstaller дублирует данные ссылками Frameworks/x -> ../Resources/x.
                    elif target not in self.allowed_targets:
                        self.check_path(relative, is_dir=name in dirnames, parents=False)
                    continue
                if name in dirnames:
                    self.check_path(relative, is_dir=True, parents=False)
                    continue
                self.files += 1
                self.check_path(relative, parents=False)
                data = path.read_bytes()
                if relative == ARCGIS_PATH:
                    # Разрешённое место ключа: проверяется только структура (check_config).
                    continue
                self.scan(data, relative, self.own_file(relative))
                self.scan_archive(relative, data)
        return self.findings


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--app', required=True, type=Path, help='путь к Phasta.app')
    parser.add_argument('--project-root', type=Path, default=ROOT)
    args = parser.parse_args(argv)
    checker = Checker(args.app, args.project_root)
    findings = sorted(set(checker.run()))
    for rule, where in findings:
        print(f'НАХОДКА [{rule}]: {where}')
    status = f'находок: {len(findings)}' if findings else 'чисто'
    print(f'check-bundle-contents: файлов {checker.files}, проверено объектов {checker.entries}; {status}')
    return 1 if findings else 0


if __name__ == '__main__':
    sys.exit(main())
