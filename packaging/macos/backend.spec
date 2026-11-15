# SPDX-License-Identifier: GPL-3.0-or-later
from pathlib import Path
import json
import os
from PyInstaller.utils.hooks import copy_metadata

root = Path(SPECPATH).resolve().parents[1]
datas = [(str(root / 'web'), 'web'), (str(root / 'LICENSE'), 'licenses'),
         (str(root / 'THIRD_PARTY.md'), 'licenses'),
         (str(root / 'build/licenses'), 'licenses/dependencies')]
# Only this deliberately distributable basemap credential enters the bundle.
# Keep the local credential file out of source control and build logs.
config_source = Path(os.environ.get('LAPSCOPE_ARCGIS_CONFIG', root / '.cache/private/arcgis.json'))
config = json.loads(config_source.read_text()) if config_source.is_file() else {}
key = config.get('arcgis_api_key', '')
if not isinstance(key, str):
    raise ValueError('ArcGIS configuration must contain a string API key')
config_output = root / 'build/arcgis.json'
config_output.write_text(json.dumps({'arcgis_api_key': key.strip()}))
config_output.chmod(0o600)
datas += [(str(config_output), '.')]
datas += copy_metadata('libxrk')
a = Analysis([str(root / 'packaging/macos/backend_entry.py')], pathex=[str(root)],
    datas=datas, hiddenimports=['app_backend.worker', 'libxrk.base', 'libxrk.gps', 'pyarrow.parquet'],
    excludes=['libxrk._aim_xrk_rs', 'tkinter', 'PyQt5', 'PyQt6', 'PySide2', 'PySide6'],
    hooksconfig={'matplotlib': {'backends': ['Agg']}})
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='phasta-backend',
          console=True, target_arch='arm64', codesign_identity=None, entitlements_file=None)
coll = COLLECT(exe, a.binaries, a.datas, name='phasta-backend')
app = BUNDLE(coll, name='PhastaRuntime.app', icon=str(root / 'build/Phasta.icns'), bundle_identifier='org.local.lapscope.runtime',
             info_plist={'LSMinimumSystemVersion': '14.0'})
