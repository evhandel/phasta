"""Public desktop connection settings; never accept a provider/server secret."""
import re
from urllib.parse import urlsplit

FIELDS = {'api_url', 'domain', 'client_id', 'audience', 'native_auth', 'apple_enabled'}


def validate_public_config(value):
    if not isinstance(value, dict) or set(value) - FIELDS:
        raise ValueError('Community configuration contains unsupported/private fields')
    for key in ('native_auth', 'apple_enabled'):
        if key in value and type(value[key]) is not bool:
            raise ValueError('Community feature flags must be boolean')
    for key in ('api_url', 'domain', 'client_id', 'audience'):
        if key in value and (not isinstance(value[key], str) or not value[key] or len(value[key]) > 2048):
            raise ValueError('Invalid public community setting')
    if value.get('api_url'):
        url = urlsplit(value['api_url'])
        if url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError('Public community API must use HTTPS without credentials')
    if value.get('domain') and not re.fullmatch(r'[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+', value['domain']):
        raise ValueError('Community domain must be a hostname')
    return dict(value)
