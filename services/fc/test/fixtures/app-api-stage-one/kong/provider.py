"""Isolated test App for the Stage 1 publisher's native Kong acceptance test."""
import base64
import json
import ssl
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
root = Path(sys.argv[1])
target = '00000000-0000-4000-8000-000000000012'
def b64(s):
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))
class App(BaseHTTPRequestHandler):
    def log_message(self, fmt, *argv):
        pass
    def do_GET(self):
        try:
            token = self.headers.get('X-TeamClu-Origin-Token', '')
            a, b, c = token.split('.')
            header, claims = json.loads(b64(a)), json.loads(b64(b))
            if (
                header['alg'] != 'RS256'
                or header['kid'] != target + '-v1'
                or claims['aud'] != target
                or claims['iss'] != 'teamclu-app-internal-kong'
                or claims['exp'] <= time.time()
                or not 0 < claims['exp'] - claims['iat'] <= 60
                or not claims['jti']
                or self.headers.get('Authorization') is not None
            ):
                raise ValueError('invalid fixture token')
            with tempfile.NamedTemporaryFile() as signature:
                signature.write(b64(c))
                signature.flush()
                subprocess.run(
                    ['openssl', 'dgst', '-sha256', '-verify',
                     str(root / 'signing-public.pem'), '-signature', signature.name],
                    input=(a + '.' + b).encode(),
                    check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
            payload = json.dumps({'caller': claims['consumername'], 'verified': True}).encode()
            self.send_response(200)
        except (KeyError, TypeError, ValueError, subprocess.CalledProcessError):
            payload = b'{"verified":false}'
            self.send_response(401)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length', str(len(payload)))

        self.end_headers()
        self.wfile.write(payload)
server = HTTPServer(('127.0.0.1', 443), App)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(root/'tls-cert.pem',root/'tls-key.pem')
server.socket = ctx.wrap_socket(server.socket,server_side=True)
server.serve_forever()
