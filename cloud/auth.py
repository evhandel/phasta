import re

import jwt
from fastapi import HTTPException


class Verifier:
    def __init__(self, domain, audience):
        if domain and not re.fullmatch(r'[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+', domain):
            raise ValueError('AUTH0_DOMAIN must be a hostname')
        self.issuer = f'https://{domain}/' if domain else None
        self.audience = audience
        self.keys = jwt.PyJWKClient(self.issuer + '.well-known/jwks.json', timeout=4) if domain else None

    def subject(self, header, required=True):
        if not header and not required:
            return None
        unauthenticated = HTTPException(401, 'A valid driver access token is required', headers={'WWW-Authenticate': 'Bearer'})
        if not header or not self.keys:
            raise unauthenticated
        scheme, _, token = header.partition(' ')
        if scheme.lower() != 'bearer' or not token or len(token) > 16384:
            raise unauthenticated
        try:
            if jwt.get_unverified_header(token).get('alg') != 'RS256':
                raise unauthenticated
            key = self.keys.get_signing_key_from_jwt(token)
            claims = jwt.decode(token, key.key, algorithms=['RS256'], audience=self.audience,
                                issuer=self.issuer, options={'require': ['iss','sub','aud','exp']})
        except (jwt.PyJWTError, ValueError):
            raise unauthenticated from None
        sub = claims['sub']
        if not isinstance(sub, str) or not sub or len(sub) > 1024 or '\x00' in sub:
            raise unauthenticated
        return sub
