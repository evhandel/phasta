# SPDX-License-Identifier: GPL-3.0-or-later
from pathlib import Path
import json
import os
import runpy
from PyInstaller.utils.hooks import copy_metadata

root = Path(SPECPATH).resolve().parents[1]
datas = [(str(root / 'web'), 'web'), (str(root / 'demo'), 'demo')]
# Only this deliberately distributable imagery credential enters the bundle.
# Verify server-side privileges separately; see docs/ARCGIS_AUDIT.md.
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
# Opt-in public production settings; an allowlist rejects accidental secrets.
community_source = os.environ.get('LAPSCOPE_COMMUNITY_CONFIG')
community_config = json.loads(Path(community_source).read_text()) if community_source else {}
validate_community = runpy.run_path(str(root / 'app_core/community_config.py'))['validate_public_config']
community_output = root / 'build/community-public.json'
community_output.write_text(json.dumps(validate_community(community_config)))
datas += [(str(community_output), '.')]
datas += copy_metadata('libxrk')
a = Analysis([str(root / 'packaging/macos/backend_entry.py')], pathex=[str(root)],
    datas=datas, hiddenimports=['app_backend.worker', 'libxrk.base', 'libxrk.gps', 'pyarrow.parquet'],
    excludes=['libxrk._aim_xrk_rs', 'tkinter', 'PyQt5', 'PyQt6', 'PySide2', 'PySide6'],
    hooksconfig={'matplotlib': {'backends': ['Agg']}})
# The pyarrow hook picks up its test data (*.parquet/*.orc/*.feather, *.pyx); the app
# doesn't need it, and scripts/check-bundle-contents.py forbids tests/ and *.parquet in the bundle.
a.datas = [entry for entry in a.datas if not entry[0].replace(os.sep, '/').startswith('pyarrow/tests/')]
# Select notices using the resolved graph, not every installed build tool.
collector = runpy.run_path(str(root / 'scripts/collect-macos-licenses.py'))
# matplotlib data unused by the Agg backend (GUI icons, examples, AFM files of non-core
# Adobe fonts) is not shipped; the list and rationale are in UNUSED_DATA in the collector.
a.datas = collector['exclude_unused_data'](a.datas)
collector['collect'](root / 'build/licenses', [*a.pure, *a.scripts, *a.datas], a.binaries)
for notice in sorted((root / 'build/licenses').rglob('*')):
    if notice.is_file():
        a.datas.append(('licenses/' + notice.relative_to(root / 'build/licenses').as_posix(), str(notice), 'DATA'))
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='phasta-backend',
          console=True, target_arch='arm64', codesign_identity=None, entitlements_file=None)
coll = COLLECT(exe, a.binaries, a.datas, name='phasta-backend')
identity = json.loads((root / 'packaging/macos/identity.json').read_text())
app = BUNDLE(coll, name='PhastaRuntime.app', icon=str(root / 'build/Phasta.icns'), bundle_identifier=identity['bundle_id'] + '.runtime',
             info_plist={'LSMinimumSystemVersion': '14.0'})
