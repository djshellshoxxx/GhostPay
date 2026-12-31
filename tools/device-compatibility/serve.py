"""Serve a built GhostPay snapshot and its same-origin QA page (Python 3.9+)."""
import argparse
import hashlib
import json
import ssl
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import MappingProxyType
from urllib.parse import urlsplit, unquote

HERE = Path(__file__).resolve().parent
LOOPBACK = "127.0.0.1"
REQUEST_TIMEOUT_SECONDS = 10
RESPONSE_CHUNK_BYTES = 64 * 1024
SNAPSHOT_POLICY = (
    "default-src 'self'; connect-src 'self'; frame-ancestors 'self'; form-action 'none'; "
    "img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:"
)
CONTENT_TYPES = {
    ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
    ".css": "text/css", ".json": "application/json", ".map": "application/json",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".ico": "image/vnd.microsoft.icon", ".woff": "font/woff", ".woff2": "font/woff2",
    ".wasm": "application/wasm", ".webmanifest": "application/manifest+json",
    ".txt": "text/plain", ".md": "text/markdown",
}

def read_snapshot(root):
    """Capture trusted files before listening; preserve the existing digest order."""
    files = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError("Use a build directory without symbolic links")
        if path.is_file():
            files[path.relative_to(root).as_posix()] = path.read_bytes()
    return files

def snapshot_id(files):
    digest = hashlib.sha256()
    for relative, data in files.items():
        digest.update(relative.encode() + b"\0" + hashlib.sha256(data).digest())
    return digest.hexdigest()

def build_id(root):
    return snapshot_id(read_snapshot(root))

def snapshot_routes(files, prefix=""):
    routes = {}
    for relative, data in files.items():
        parts = Path(relative).parts
        if any(part.startswith(".") for part in parts) or "\\" in relative:
            continue
        if not prefix and parts[0] == "qa":
            continue  # The companion page owns this prefix, as before.
        mime = CONTENT_TYPES.get(Path(relative).suffix.lower(), "application/octet-stream")
        routes[prefix + "/" + relative] = (data, mime)
        if relative == "index.html":
            routes[prefix + "/"] = (data, mime)
    return routes

def loopback_host_headers(port):
    names = (LOOPBACK, "localhost")
    return frozenset(name + suffix for name in names for suffix in ("", f":{port}"))

class Handler(BaseHTTPRequestHandler):
    # A stalled client cannot hold a worker thread, or a TLS handshake, open indefinitely.
    timeout = REQUEST_TIMEOUT_SECONDS

    def __init__(self, *args, routes, **kwargs):
        self.routes = routes
        super().__init__(*args, **kwargs)

    def handle(self):
        # TLS handshakes run here, not in accept(), so a silent client cannot block the others.
        if isinstance(self.connection, ssl.SSLSocket):
            try:
                self.connection.do_handshake()
            except OSError:  # Includes ssl.SSLError and the timeout; stay silent.
                return
        super().handle()

    def log_message(self, *args):
        pass

    def do_GET(self):
        if len(self.headers.get_all("Host") or []) > 1:
            return self.send_error(400)  # RFC 9112 section 3.2.
        if (self.headers.get("Host") or "").lower() not in self.server.allowed_hosts:
            return self.send_error(421)  # Only the loopback origin, which defeats DNS rebinding.
        route = unquote(urlsplit(self.path).path)
        entry = self.routes.get(route)
        if entry is None:
            return self.send_error(404)
        data, mime = entry
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", SNAPSHOT_POLICY)
        self.end_headers()
        try:
            # The timeout bounds each write as a whole, so a slow reader needs the body in pieces.
            body = memoryview(data)
            for start in range(0, len(body), RESPONSE_CHUNK_BYTES):
                self.wfile.write(body[start:start + RESPONSE_CHUNK_BYTES])
        except (BrokenPipeError, ConnectionResetError):
            pass

def make_server(root, host, port, revision, *, expected_sha256=None):
    if host not in (LOOPBACK, "localhost"):
        raise ValueError("The compatibility server only binds to loopback")
    root = root.resolve()
    if not (root / "index.html").is_file() or not (root / "assets").is_dir():
        raise ValueError("Select the built apps/web/dist directory")
    files = read_snapshot(root)
    metadata = json.loads(files["build-info.json"])
    if metadata.get("commit") != revision:
        raise ValueError("The supplied source revision differs from build-info.json")
    digest = snapshot_id(files)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError("The bundled snapshot digest changed")
    identity = {"source": revision, "tree_sha256": digest}
    routes = snapshot_routes(files)
    routes.update(snapshot_routes(read_snapshot(HERE / "web"), "/qa"))
    routes["/qa/build.json"] = (json.dumps(identity).encode(), "application/json")
    server = ThreadingHTTPServer((LOOPBACK, port), partial(Handler, routes=MappingProxyType(routes)))
    server.snapshot_sha256 = digest
    server.allowed_hosts = loopback_host_headers(server.server_port)  # Port 0 is resolved now.
    return server

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", type=Path, default=HERE / "snapshot")
    parser.add_argument("--revision", default=None, help="Source commit of a replacement build")
    parser.add_argument("--bind", choices=(LOOPBACK, "localhost"), default=LOOPBACK)
    parser.add_argument("--port", type=int, default=4173)
    parser.add_argument("--cert", type=Path)
    parser.add_argument("--key", type=Path)
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error("Provide the certificate and key together")
    bundled = args.build.resolve() == (HERE / "snapshot").resolve()
    if not args.revision and not bundled:
        parser.error("Supply --revision for an alternate build")
    info = json.loads((HERE / "snapshot-id.json").read_text()) if bundled else {}
    try:
        server = make_server(args.build, args.bind, args.port, args.revision or info["source"],
                             expected_sha256=info.get("tree_sha256"))
    except ValueError as exc:
        parser.error(str(exc))
    if args.cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(args.cert, args.key)
        server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
    print(f'Open {"https" if args.cert else "http"}://{args.bind}:{server.server_port}/qa/', flush=True)
    server.serve_forever()
