"""Version and build number of the running app.

In the packaged app the only source is Contents/Info.plist of the bundle
the backend runs from (CFBundleShortVersionString / CFBundleVersion); they are
written by scripts/build-macos.sh. When run from source the version comes from
packaging/macos/version.json and there is no build number (build = None).
"""
from functools import lru_cache
import json
from pathlib import Path
import plistlib
import sys


def _from_bundle(executable):
    # Contents/MacOS/phasta-backend -> Contents/Info.plist; reading its own bundle
    # is allowed in the App Sandbox.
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

    Values are read once on the first call and describe the running code,
    even if the bundle is later replaced on disk. Unknown fields are None.
    """
    return dict(_cached())


@lru_cache(maxsize=1)
def _cached():
    try:
        return _from_bundle(sys.executable) if getattr(sys, 'frozen', False) else _from_checkout()
    except (OSError, ValueError, plistlib.InvalidFileException):
        return {'version': None, 'build': None, 'source': 'unknown'}
