"""App template and standalone export privacy regressions."""
import json
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request, urlopen

import comparison


class AppViewerTests(unittest.TestCase):
    def test_community_compare_navigation_is_html_without_analysis_runtime(self):
        with patch.dict(sys.modules, {name: None for name in ('comparison', 'numpy', 'telemetry')}):
            from app_backend.api import API
            server = API(None, None, None, 'viewer-test').server
            self.addCleanup(server.server_close)
            server.timeout = 3
            thread = threading.Thread(target=server.handle_request)
            thread.start()
            self.addCleanup(thread.join)
            url = f'http://127.0.0.1:{server.server_port}/viewer?view=compare&externalLap=1'
            headers = {'Cookie': 'lapscope_session=viewer-test'}
            with urlopen(Request(url, headers=headers), timeout=3) as response:
                self.assertEqual(response.headers.get_content_type(), 'text/html')
                self.assertIn(b'/assets/viewer-loader.js', response.read())

    def test_viewer_masthead_is_the_app_masthead(self):
        import re
        from app_core.viewer_page import WEB
        app = (WEB / 'app.html').read_text(encoding='utf-8')
        start = app.index('<div class="masthead">')
        masthead = app[start:app.index('</button></div></div>', start) + len('</button></div></div>')]
        document = comparison.render_app_viewer()
        expected = masthead.replace('href="#', 'href="/#').replace('data-nav="library"', 'data-nav="library" aria-current="page"', 1)
        self.assertIn(expected, document)
        self.assertEqual(re.findall(r'data-nav="([a-z]+)"', document), ['library', 'tracks', 'device', 'settings'])
        self.assertIn('id="communityAccountEntry"', document)
        self.assertNotIn('href="#', document.split('<main>')[0])

    def test_dynamic_viewer_bootstraps_same_origin_without_embedded_samples(self):
        document = comparison.render_app_viewer()
        self.assertIn('/assets/viewer-loader.js', document)
        self.assertIn("connect-src 'self'", document)
        self.assertIn('href="/"', document)
        self.assertIn('<script id="comparison-data" type="application/json">{}</script>', document)
        self.assertNotIn('@@', document)
        # Smoothing and markers are configured on the settings screen in the app; the "?" help remains.
        self.assertNotIn('id="standaloneSettings"', document)
        self.assertNotIn('id="smoothing"', document)
        self.assertIn('id="analysisHelp"', document)
        self.assertIn('id="analysisSettings"', document)

    def test_standalone_report_keeps_local_analysis_settings_inside_help(self):
        document = comparison.render_payload({'track': 'Test', 'laps': []})
        help_panel = document[document.index('id="analysisHelp"'):]
        help_panel = help_panel[:help_panel.index('</div>')]
        self.assertIn('id="standaloneSettings"', help_panel)
        self.assertIn('id="smoothing"', help_panel)
        # Markers are toggled by the A-D checkboxes in the map legend; there is no separate setting.
        self.assertNotIn('id="standaloneZones"', document)
        self.assertEqual(document.count('id="chartAxis"'), 1)
        self.assertNotIn('id="comparisonMode"', document)

    def test_bundled_map_key_is_injected_only_into_app_and_escaped(self):
        from app_core.viewer_page import render_app_viewer
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'arcgis.json').write_text(json.dumps({'arcgis_api_key': 'test</script>key', 'unrelated_secret': 'not-shipped'}))
            with patch('app_core.imagery.resources', return_value=root), patch.dict('os.environ', {}, clear=True):
                document = render_app_viewer()
                self.assertIn('test\\u003c/script>key', document)
                self.assertNotIn('not-shipped', document)
                self.assertNotIn('test</script>key', document)
                exported = comparison.render_payload({'track': 'Test', 'laps': []})
                self.assertNotIn('test\\u003c/script>key', exported)
                self.assertNotIn('test</script>key', exported)
                # The map terms link comes together with the key and also goes only into the app.
                self.assertIn('"terms_url": "https://evhandel.github.io/phasta/map-terms/"', document)
                self.assertNotIn('phasta/map-terms/', exported)

    def test_map_terms_link_needs_a_map_key(self):
        from app_core.viewer_page import _map_config
        with patch('app_core.viewer_page.app_map_config', return_value={}):
            self.assertEqual(_map_config(), {})
        with patch('app_core.viewer_page.app_map_config', return_value={'arcgis_api_key': 'k'}), \
                patch('app_core.viewer_page.public_pages', return_value={'map_terms': ''}):
            self.assertEqual(_map_config(), {'arcgis_api_key': 'k'})

    def test_export_never_reads_local_map_key_or_app_bootstrap(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copytree(comparison.WEB, root / 'web')
            (root / 'arcgis.json').write_text(json.dumps({'arcgis_api_key': 'must-not-be-exported'}))
            with patch.object(comparison, 'WEB', root / 'web'), patch('app_core.imagery.resources', return_value=root):
                document = comparison.render_payload({'track': '<test>', 'laps': []})
        self.assertNotIn('must-not-be-exported', document)
        self.assertNotIn('/api/v1/', document)
        self.assertNotIn('/assets/viewer-loader.js', document)
        self.assertIn('&lt;test&gt;', document)


if __name__ == '__main__':
    unittest.main()
