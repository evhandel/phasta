import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from app_backend.community import Community, CommunityError


class CatalogTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        paths = SimpleNamespace(root=Path(directory.name), cache=Path(directory.name))
        self.bridge = Community(SimpleNamespace(paths=paths), auth=object())
        self.bridge.remote = Mock()

    def tracks(self):
        return self.bridge.route("GET", "tracks", "", {})

    def test_first_launch_offline(self):
        self.bridge.remote.side_effect = CommunityError("offline")
        data = self.tracks()
        self.assertEqual(data["source"], "bundled")
        self.assertEqual(data["warning"], "offline")
        self.assertEqual([c["id"] for t in data["tracks"] for c in t["configurations"]],
                         ["pomposa-k2", "rim-sport", "rus-right"])

    def test_retry_updates_cache_and_invalid_response_keeps_last_good_catalog(self):
        live = {"tracks": [{"id": "new", "name": "New", "configurations": [{"id": "layout", "name": "Layout"}]}]}
        self.bridge.remote.side_effect = [CommunityError("offline"), live, {"tracks": [{}]},
                                         {"tracks": []}, CommunityError("offline")]
        self.assertEqual(self.tracks()["source"], "bundled")
        self.assertEqual(self.tracks(), live)
        cached = self.tracks()
        self.assertEqual(cached["source"], "cached")
        self.assertEqual(cached["tracks"], live["tracks"])
        self.assertEqual(self.tracks(), {"tracks": []})
        self.assertEqual(self.tracks()["tracks"], [])

    def test_damaged_cache_on_offline_launch(self):
        (self.bridge.library.paths.cache / "community-tracks.sqlite").write_bytes(b"damaged")
        self.bridge.remote.side_effect = CommunityError("offline")
        self.assertEqual(self.tracks()["source"], "bundled")
