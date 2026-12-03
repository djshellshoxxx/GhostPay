"""Serve a built GhostPay snapshot and its same-origin QA page (Python 3.9+)."""
import argparse
import hashlib
import ipaddress
import json
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import MappingProxyType
from urllib.parse import urlsplit, unquote

HERE = Path(__file__).resolve().parent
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

LOOPBACK_NAMES = ("localhost",)
REQUEST_TIMEOUT_SECONDS = 10

def is_loopback(host):
    """True only for an IPv4 loopback literal or the name localhost (bound as 127.0.0.1)."""
    if host in LOOPBACK_NAMES:
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False  # Hostnames other than localhost and "" (all interfaces) are not loopback.
    return address.version == 4 and address.is_loopback

class Handler(BaseHTTPRequestHandler):
    # A stalled or slow client cannot hold a worker thread (or, with TLS, the handshake) indefinitely.
    timeout = REQUEST_TIMEOUT_SECONDS

    def handle(self):
        # The listening socket defers the TLS handshake to this worker thread so one silent
        # client cannot block accept() for everyone else.
        if isinstance(self.connection, ssl.SSLSocket):
            try:
                self.connection.do_handshake()
            except (ssl.SSLError, OSError):
                self.close_connection = True
                return
        super().handle()

    def log_message(self, *args):
        # Deliberately silent: request lines, client addresses and headers are never written out.
        pass

    def do_GET(self):
        if len(self.headers.get_all("Host") or []) > 1:
            # RFC 9112 section 3.2: more than one Host field is a client error. Checking only the
            # first one would let a proxy and this server disagree about the target origin.
            return self.send_error(400)
        allowed = self.server.allowed_hosts
        if allowed is not None and (self.headers.get("Host") or "").lower() not in allowed:
            # A loopback server only answers its own origin, which defeats DNS rebinding.
            return self.send_error(421)
        route = unquote(urlsplit(self.path).path)
        entry = self.server.routes.get(route)
        if entry is None:
            return self.send_error(404)
        data, mime = entry
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "connect-src 'self'; frame-ancestors 'self'; form-action 'none'")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

def loopback_host_headers(port):
    names = ("127.0.0.1", "localhost")
    return frozenset(name + suffix for name in names for suffix in ("", f":{port}"))

def make_server(root, host, port, revision, expected_digest=None, allow_lan=False):
    """Capture the build once, check its identity, then bind.

    Every check runs on the same in-memory capture that is served, so a rebuild on disk between the
    check and the bind cannot change what is served under the reported digest. A non-loopback bind
    requires allow_lan, which the CLI grants only with a TLS certificate.
    """
    loopback = is_loopback(host)
    if not loopback and not allow_lan:
        raise ValueError("Bind to 127.0.0.1 or localhost; LAN serving requires HTTPS")
    root = root.resolve()
    if not (root / "index.html").is_file() or not (root / "assets").is_dir():
        raise ValueError("Select the built apps/web/dist directory")
    files = read_snapshot(root)
    if "build-info.json" not in files:
        raise ValueError("The build has no build-info.json")
    metadata = json.loads(files["build-info.json"])
    if metadata.get("commit") != revision:
        raise ValueError("The supplied source revision differs from build-info.json")
    identity = {"source": revision, "tree_sha256": snapshot_id(files)}
    if expected_digest is not None and identity["tree_sha256"] != expected_digest:
        raise ValueError("The bundled snapshot digest changed")
    routes = snapshot_routes(files)
    routes.update(snapshot_routes(read_snapshot(HERE / "web"), "/qa"))
    routes["/qa/build.json"] = (json.dumps(identity).encode(), "application/json")
    bind_host = "127.0.0.1" if host in LOOPBACK_NAMES else host
    server = ThreadingHTTPServer((bind_host, port), Handler)
    server.daemon_threads = True
    server.routes = MappingProxyType(routes)
    server.identity = MappingProxyType(identity)
    # The port is known only after binding (port 0 picks an ephemeral one). A LAN server is reached
    # by whatever name its certificate carries, so only the loopback origin is pinned.
    server.allowed_hosts = loopback_host_headers(server.server_port) if loopback else None
    return server

def enable_tls(server, cert, key):
    """Serve TLS 1.2+ only; each handshake runs (with the request timeout) in its worker thread."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", type=Path, default=HERE / "snapshot")
    parser.add_argument("--revision", default=None, help="Source commit of a replacement build")
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4173)
    parser.add_argument("--cert", type=Path)
    parser.add_argument("--key", type=Path)
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error("Provide the certificate and key together")
    if not is_loopback(args.bind) and not args.cert:
        parser.error("LAN devices need HTTPS with a certificate trusted by the device")
    bundled = args.build.resolve() == (HERE / "snapshot").resolve()
    if not args.revision and not bundled:
        parser.error("Supply --revision for an alternate build")
    info = json.loads((HERE / "snapshot-id.json").read_text()) if bundled else {}
    try:
        # One capture: the bundled digest is checked against exactly the bytes that will be served.
        server = make_server(args.build, args.bind, args.port, args.revision or info["source"],
                             expected_digest=info.get("tree_sha256"), allow_lan=bool(args.cert))
    except ValueError as exc:
        parser.error(str(exc))
    if args.cert:
        enable_tls(server, args.cert, args.key)
    print(f'Open {"https" if args.cert else "http"}://{args.bind}:{server.server_port}/qa/', flush=True)
    server.serve_forever()
