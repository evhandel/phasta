"""Public support contact shown by «Report a problem» and the settings.

The only configuration place for the app: the public support e-mail and the addresses of
the public pages (GitHub Pages from `site/`): support, privacy policy,
map terms. If both contact fields are empty (or the value failed
validation), the interface shows neutral text without an address, and the report writes
«not configured». Only public values go here (an address for users
or an HTTPS support page), no tokens or private addresses.
The community section reads it through the local `/api/v1/support` too, so no cloud request
is needed. The cloud keeps its own copy (`SUPPORT_EMAIL`, `/v1/policy`) for older clients.
"""
import re
from urllib.parse import urlsplit

SUPPORT_EMAIL = 'evhandel@gmail.com'
SITE_URL = 'https://evhandel.github.io/phasta/'
SUPPORT_URL = SITE_URL + 'support/'
PRIVACY_URL = SITE_URL + 'privacy/'
MAP_TERMS_URL = SITE_URL + 'map-terms/'


def support_contact(email=None, url=None):
    """{'email': str, 'url': str}; an invalid value is treated as not configured."""
    email = SUPPORT_EMAIL if email is None else email
    url = SUPPORT_URL if url is None else url
    if not (isinstance(email, str) and re.fullmatch(r'[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+', email)):
        email = ''
    return {'email': email, 'url': url if _public_https(url) else ''}


def public_pages(support=None, privacy=None, map_terms=None):
    """«About Phasta» links and map attribution; an unverified address is an empty string."""
    pages = {'support': SUPPORT_URL if support is None else support,
             'privacy': PRIVACY_URL if privacy is None else privacy,
             'map_terms': MAP_TERMS_URL if map_terms is None else map_terms}
    return {key: value if _public_https(value) else '' for key, value in pages.items()}


def _public_https(url):
    parts = urlsplit(url) if isinstance(url, str) else None
    return bool(parts and parts.scheme == 'https' and parts.hostname and not parts.username
                and not parts.password and not parts.query)
