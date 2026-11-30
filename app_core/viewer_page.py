"""HTML shell for the app viewer, independent of lap analysis and export."""
import re
import json
from .imagery import app_map_config

from .paths import resources
from .support import public_pages

WEB = resources() / "web"


def _app_masthead():
    """The app's own masthead from app.html, so every page has the same header.

    Links point at the app page (/#library, /#tracks, ...); "Sessions" is the current section,
    as the analysis belongs to a session. The Account button is wired in viewer-loader.js.
    """
    app = (WEB / 'app.html').read_text(encoding='utf-8')
    match = re.search(r'<div class="masthead">.*?</nav><button type="button" id="communityAccountEntry"[^>]*>.*?</button></div></div>', app, flags=re.S)
    if not match:
        raise RuntimeError('masthead not found in app.html')
    masthead = match[0].replace('href="#', 'href="/#')
    return masthead.replace('data-nav="library"', 'data-nav="library" aria-current="page"', 1)


def _map_config():
    """ArcGIS key and map terms link — only in the app, not in the HTML export."""
    config = app_map_config()
    terms = public_pages()['map_terms']
    return {**config, 'terms_url': terms} if config and terms else config


def render_app_viewer():
    """App viewer bootstraps authenticated metadata then selected samples only."""
    document = (WEB / "comparison.html").read_text(encoding="utf-8")
    document = document.replace('class="analysis-page"', 'class="analysis-page native-app"')
    document = document.replace("script-src ", "script-src 'self' ").replace("style-src ", "style-src 'self' ").replace("connect-src ", "connect-src 'self' ")
    document = document.replace("font-src data:", "font-src 'self'")
    document = document.replace("img-src https:", "img-src 'self' https:")
    document = document.replace("@@MASTHEAD@@", _app_masthead())
    document = document.replace("<style>@@CSS@@</style>", '<link rel="stylesheet" href="/assets/comparison.css"><link rel="stylesheet" href="/assets/depot.css">')
    document = document.replace('<script>@@I18N_JS@@</script><script>@@VIEWER_I18N_JS@@</script><script>@@TILES_JS@@</script><script>@@COMMON_START_JS@@</script><script>@@JS@@</script>', '<script src="/assets/diagnostics.js"></script><script src="/assets/i18n.js"></script><script src="/assets/i18n-shell.js"></script><script src="/assets/i18n-viewer.js"></script><script src="/assets/map-tiles.js"></script><script src="/assets/common-start.js"></script><script src="/assets/viewer-loader.js"></script>')
    document = re.sub(r'<fieldset id="standaloneSettings".*?</fieldset>', '', document, flags=re.S)
    document = document.replace("@@TITLE@@", "Phasta").replace("@@PAYLOAD@@", "{}").replace("@@MAP_CONFIG@@", json.dumps(_map_config()).replace("<", "\\u003c"))
    document = document.replace('href="../index.html"', 'href="/"')
    document = document.replace("в этом браузере", "в библиотеке приложения")
    return document
