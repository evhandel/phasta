"""Версия и номер сборки запущенного приложения.

В упакованном приложении единственный источник — Contents/Info.plist того бандла,
из которого запущен backend (CFBundleShortVersionString / CFBundleVersion); их
записывает scripts/build-macos.sh. При запуске из исходников версия берётся из
packaging/macos/version.json, а номера сборки нет (build = None).
"""
from functools import lru_cache
import json
from pathlib import Path
import plistlib
import sys


def _from_bundle(executable):
    # Contents/MacOS/phasta-backend → Contents/Info.plist; чтение своего бандла
    # разрешено в App Sandbox.
    info = Path(executable).resolve().parent.parent / 'Info.plist'
    with info.open('rb') as stream:
        plist = plistlib.load(stream)
    version, build = plist.get('CFBundleShortVersionString'), plist.get('CFBundleVersion')
    return {'version': version if isinstance(version, str) else None,
            'build': build if isinstance(build, str) else None, 'source': 'bundle'}


def _from_checkout():
    source = Path(__file__).resolve().parent.parent / 'packaging/macos/version.json'
    version = json.loads(source.read_text(encoding='utf-8')).get('version')
    return {'version': version if isinstance(version, str) else None, 'build': None, 'source': 'checkout'}


def app_version():
    """{'version': '0.3.3', 'build': '10', 'source': 'bundle'|'checkout'|'unknown'}.

    Значения читаются один раз при первом вызове и описывают запущенный код,
    даже если бандл потом заменили на диске. Неизвестные поля — None.
    """
    return dict(_cached())


@lru_cache(maxsize=1)
def _cached():
    try:
        return _from_bundle(sys.executable) if getattr(sys, 'frozen', False) else _from_checkout()
    except (OSError, ValueError, plistlib.InvalidFileException):
        return {'version': None, 'build': None, 'source': 'unknown'}
