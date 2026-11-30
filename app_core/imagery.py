"""Distributable imagery credential; never read by HTML exports.

Privileges are managed in ArcGIS, not enforced by this loader. See ARCGIS_AUDIT.md.
"""
import json
import os
from pathlib import Path

from .paths import resources


def app_map_config():
    root = resources()
    configured = os.environ.get('LAPSCOPE_ARCGIS_CONFIG')
    path = Path(configured) if configured else root / 'arcgis.json'
    if not configured and not path.is_file():
        path = root / '.cache/private/arcgis.json'
    try:
        value = json.loads(path.read_text(encoding='utf-8')).get('arcgis_api_key', '')
    except (OSError, ValueError, AttributeError):
        return {}
    return {'arcgis_api_key': value.strip()} if isinstance(value, str) and value.strip() else {}
