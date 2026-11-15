"""Loopback-only test identity provider for desktop/HTTP integration tests."""
import base64
import hashlib
import json
import secrets
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlencode, urlsplit

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa


class DriverProvider:
    audience = 'https://api.phasta.local'
    client_id = 'phasta-test-desktop'
    callback = 'http://127.0.0.1:43821/callback'

    def __init__(self):
        self.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        public_key = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.private_key.public_key()))
        self.keys = {'keys': [{**public_key, 'kid':'local-test', 'use':'sig', 'alg':'RS256'}]}
        self.codes = {}
        self.refresh = {}
        self.user = 'A'
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send_json(self, status, data):
                content = json.dumps(data).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def do_GET(self):
                path = urlsplit(self.path)
                if path.path == '/.well-known/jwks.json':
                    return self.send_json(200, fixture.keys)
                args = {k:v[0] for k,v in parse_qs(path.query).items()}
                if path.path != '/authorize' or any(args.get(k) != v for k,v in {
                        'client_id':fixture.client_id,'response_type':'code','redirect_uri':fixture.callback,
                        'audience':fixture.audience,'code_challenge_method':'S256','connection':'google-oauth2'}.items()):
                    return self.send_json(400, {'error':'invalid_request'})
                if not args.get('state') or not args.get('code_challenge'):
                    return self.send_json(400, {'error':'invalid_request'})
                code = secrets.token_urlsafe(32)
                fixture.codes[code] = (fixture.user, args['code_challenge'])
                self.send_response(302)
                self.send_header('Location', fixture.callback + '?' + urlencode({'state':args['state'], 'code':code}))
                self.end_headers()

            def do_POST(self):
                path = urlsplit(self.path)
                if path.path != '/oauth/token':
                    return self.send_json(404, {})
                raw = self.rfile.read(int(self.headers.get('Content-Length', 0)))
                args = json.loads(raw) if self.headers.get_content_type() == 'application/json' else {k:v[0] for k,v in parse_qs(raw.decode()).items()}
                if args.get('client_id') != fixture.client_id:
                    return self.send_json(400, {'error':'invalid_client'})
                if args.get('grant_type') == 'authorization_code':
                    user, challenge = fixture.codes.pop(args.get('code'), (None,None))
                    actual = base64.urlsafe_b64encode(hashlib.sha256(args.get('code_verifier','').encode()).digest()).rstrip(b'=').decode()
                    if user is None or challenge != actual or args.get('redirect_uri') != fixture.callback:
                        return self.send_json(400, {'error':'invalid_grant'})
                elif args.get('grant_type') == 'refresh_token':
                    user = fixture.refresh.pop(args.get('refresh_token'), None)
                    if user is None:
                        return self.send_json(400, {'error':'invalid_grant'})
                else:
                    return self.send_json(400, {'error':'unsupported_grant_type'})
                refresh = secrets.token_urlsafe(32)
                fixture.refresh[refresh] = user
                return self.send_json(200, {'access_token':fixture.token(user),'refresh_token':refresh,
                                            'expires_in':600,'token_type':'Bearer'})

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.issuer = f'http://127.0.0.1:{self.server.server_port}/'
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def token(self, user, **claims):
        return jwt.encode({'iss':self.issuer, 'aud':self.audience, 'sub':'driver|' + user,
                           'iat':int(time.time()), 'exp':int(time.time())+600, **claims},
                          self.private_key, algorithm='RS256', headers={'kid':'local-test'})

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
