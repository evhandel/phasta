"""Writable user paths; resources are always read-only."""
import os
from pathlib import Path
import sys

# CLI compatibility only. The native shell supplies sandbox-aware directories.
BUNDLE_ID = 'org.local.lapscope'
ANALYSIS_VERSION = 'libxrk-0.13.0-preparation-2-format-1'


def resources():
    return Path(getattr(sys, '_MEIPASS', Path(__file__).resolve().parent.parent))


class Paths:
    def __init__(self, root=None):
        self.root = Path(root or os.environ.get('LAPSCOPE_DATA_DIR') or Path.home() / 'Library' / 'Application Support' / BUNDLE_ID).resolve()
        self.cache = (Path(os.environ['LAPSCOPE_CACHE_DIR']).resolve() if os.environ.get('LAPSCOPE_CACHE_DIR')
                      else self.root / 'cache' if root or os.environ.get('LAPSCOPE_DATA_DIR')
                      else Path.home() / 'Library' / 'Caches' / BUNDLE_ID)
        for name in ('originals', 'manifests', 'derived', 'staging', 'logs'):
            setattr(self, name, self.root / name)
        for path in (self.root, self.cache, self.originals, self.manifests, self.derived, self.staging, self.logs):
            path.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.environ.setdefault('MPLCONFIGDIR', str(self.cache / 'matplotlib'))
        os.environ.setdefault('XDG_CACHE_HOME', str(self.cache))
