#!/usr/bin/env python3
"""Collect installed distribution licenses without copying developer data."""
import importlib.metadata
from pathlib import Path
import shutil
import sys

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
for distribution in importlib.metadata.distributions():
    name = distribution.metadata['Name']
    directory = out / name
    for item in distribution.files or []:
        if any(word in item.name.lower() for word in ('license', 'copying', 'notice')):
            source = Path(distribution.locate_file(item))
            if source.is_file():
                directory.mkdir(exist_ok=True)
                shutil.copy2(source, directory / ('_'.join(item.parts)))
    directory.mkdir(exist_ok=True)
    (directory / 'METADATA.txt').write_text(f"{name} {distribution.version}\n{distribution.metadata.get('License-Expression') or distribution.metadata.get('License', '')}\n", encoding='utf-8')
python_license = Path(sys.base_prefix) / 'Resources' / 'English.lproj' / 'License.rtf'
if python_license.exists():
    shutil.copy2(python_license, out / 'Python-License.rtf')
