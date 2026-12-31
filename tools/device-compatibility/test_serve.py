"""Ordinary local fixture checks for the compatibility server (stdlib only)."""
import contextlib
import hashlib
import http.client
import io
import json
from pathlib import Path
import runpy
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

import serve


class SnapshotServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.revision = "1" * 40
        (self.root / "assets").mkdir()
        self.files = {
            "index.html": b"<!doctype html><title>Local fixture</title>",
            "help.html": b"<!doctype html><title>Help</title>",
            "assets/main.js": b"export const fixture = true;",
            "assets/main.css": b"body { color: black; }",
            "assets/icon.svg": b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
            "assets/sample.bin": b"local fixture bytes",
            "build-info.json": json.dumps({"commit": self.revision}).encode(),
        }
        for relative, data in self.files.items():
            (self.root / relative).write_bytes(data)

    @contextlib.contextmanager
    def running_server(self, *, expected_sha256=None):
        server = serve.make_server(self.root, "127.0.0.1", 0, self.revision, expected_sha256=expected_sha256)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01})
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def get(self, server, route):
        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
        try:
            connection.request("GET", route)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def test_root_and_qa_pages_keep_their_routes(self):
        with self.running_server() as server:
            for route in ["/", "/?compat=1", "/index.html", "/help.html"]:
                with self.subTest(route=route):
                    status, headers, data = self.get(server, route)
                    self.assertEqual(status, 200)
                    self.assertEqual(headers["Content-Type"], "text/html")
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    self.assertEqual(headers["Referrer-Policy"], "no-referrer")
                    policy = headers["Content-Security-Policy"]
                    self.assertIn("default-src 'self'", policy)
                    self.assertIn("connect-src 'self'", policy)
                    self.assertIn("frame-ancestors 'self'", policy)
                    self.assertIn("form-action 'none'", policy)
                    self.assertEqual(data, self.files["help.html" if route == "/help.html" else "index.html"])
            for route in ["/qa/", "/qa/index.html"]:
                status, headers, data = self.get(server, route)
                self.assertEqual(status, 200)
                self.assertEqual(headers["Content-Type"], "text/html")
                self.assertEqual(data, (serve.HERE / "web/index.html").read_bytes())
            status, headers, data = self.get(server, "/qa/check.js")
            self.assertEqual(status, 200)
            self.assertIn(headers["Content-Type"], ["text/javascript", "application/javascript"])
            self.assertEqual(data, (serve.HERE / "web/check.js").read_bytes())

    def test_assets_have_expected_bytes_and_closed_content_types(self):
        expected = {"main.js": "text/javascript", "main.css": "text/css",
                    "icon.svg": "image/svg+xml", "sample.bin": "application/octet-stream"}
        with self.running_server() as server:
            for name, mime in expected.items():
                with self.subTest(asset=name):
                    status, headers, data = self.get(server, "/assets/" + name)
                    self.assertEqual(status, 200)
                    self.assertEqual(headers["Content-Type"], mime)
                    self.assertEqual(data, self.files["assets/" + name])
                    self.assertEqual(int(headers["Content-Length"]), len(data))

    def test_unknown_routes_and_directories_are_not_pages(self):
        with self.running_server() as server:
            for route in ["/missing.html", "/assets/", "/qa/missing.json"]:
                with self.subTest(route=route):
                    self.assertEqual(self.get(server, route)[0], 404)

    def test_files_added_after_start_do_not_join_the_identified_snapshot(self):
        with self.running_server() as server:
            (self.root / "later.txt").write_text("not in the started snapshot")
            self.assertEqual(self.get(server, "/later.txt")[0], 404)

    def test_served_snapshot_and_build_identity_remain_consistent(self):
        original_id = serve.build_id(self.root)
        with self.running_server(expected_sha256=original_id) as server:
            self.assertEqual(server.snapshot_sha256, original_id)
            (self.root / "assets/main.js").write_text("changed after server startup")
            self.assertEqual(self.get(server, "/assets/main.js")[2], self.files["assets/main.js"])
            status, headers, body = self.get(server, "/qa/build.json")
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Type"], "application/json")
            self.assertEqual(json.loads(body), {"source": self.revision, "tree_sha256": original_id})

    def test_changed_bundle_is_refused_before_binding(self):
        original_id = serve.build_id(self.root)
        (self.root / "assets/main.js").write_text("another build")
        with mock.patch.object(serve, "ThreadingHTTPServer") as factory:
            with self.assertRaisesRegex(ValueError, "bundled snapshot digest changed"):
                serve.make_server(self.root, "127.0.0.1", 0, self.revision, expected_sha256=original_id)
            factory.assert_not_called()

    def test_build_digest_preserves_the_existing_file_order_and_format(self):
        # A directory and a similarly named file exercise the existing Path ordering.
        (self.root / "assets-info.txt").write_text("ordinary build metadata")
        digest = hashlib.sha256()
        for path in sorted(self.root.rglob("*")):
            if path.is_file():
                digest.update(path.relative_to(self.root).as_posix().encode() + b"\0" +
                              hashlib.sha256(path.read_bytes()).digest())
        self.assertEqual(serve.build_id(self.root), digest.hexdigest())

    def test_build_source_must_match_before_server_creation(self):
        with mock.patch.object(serve, "ThreadingHTTPServer") as factory:
            with self.assertRaisesRegex(ValueError, "source revision differs"):
                serve.make_server(self.root, "127.0.0.1", 0, "2" * 40)
            factory.assert_not_called()

    def run_cli(self, extra):
        args = [str(serve.HERE / "serve.py"), "--build", str(self.root), "--revision", self.revision, *extra]
        with mock.patch("sys.argv", args), contextlib.redirect_stdout(io.StringIO()):
            return runpy.run_path(str(serve.HERE / "serve.py"), run_name="__main__")

    def get_with_hosts(self, server, hosts):
        connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
        try:
            connection.putrequest("GET", "/", skip_host=True)
            for host in hosts:
                connection.putheader("Host", host)
            connection.endheaders()
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    def test_loopback_server_answers_only_its_own_origin(self):
        with self.running_server() as server:
            port = server.server_port
            # The README's adb reverse keeps the port, so a phone sends one of these too.
            for host in [f"127.0.0.1:{port}", f"localhost:{port}", "127.0.0.1", "localhost", f"LOCALHOST:{port}"]:
                with self.subTest(host=host):
                    self.assertEqual(self.get_with_hosts(server, [host])[0], 200)
            for hosts in [["lab.example"], [f"lab.example:{port}"], [f"127.0.0.1:{port + 1}"],
                          [f"127.0.0.1.lab.example:{port}"], [""], []]:
                with self.subTest(hosts=hosts):
                    status, data = self.get_with_hosts(server, hosts)
                    self.assertEqual(status, 421)
                    self.assertNotIn(self.files["index.html"], data)

    def test_a_request_with_more_than_one_host_header_is_rejected(self):
        with self.running_server() as server:
            own = f"127.0.0.1:{server.server_port}"
            for hosts in [[own, "lab.example"], ["lab.example", own], [own, own]]:
                with self.subTest(hosts=hosts):
                    status, data = self.get_with_hosts(server, hosts)
                    self.assertEqual(status, 400)
                    self.assertNotIn(self.files["index.html"], data)

    def test_idle_connections_time_out(self):
        self.assertEqual(serve.Handler.timeout, 10)
        with mock.patch.object(serve.Handler, "timeout", .2), self.running_server() as server:
            with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as sock:
                self.assertEqual(sock.recv(1), b"")

    def test_a_slow_but_steady_client_gets_the_whole_file(self):
        # A socket timeout bounds a whole sendall, so the body has to be written in pieces.
        data = bytes(16 * 1024 * 1024)
        (self.root / "assets/large.bin").write_bytes(data)
        rate = 8 * 1024 * 1024  # Bytes per second: about 2 s in all, well over the patched timeout.
        received = bytearray()
        with mock.patch.object(serve.Handler, "timeout", .75), self.running_server() as server:
            with socket.socket() as sock:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 256 * 1024)  # Little room to hide in.
                sock.settimeout(3)
                sock.connect(("127.0.0.1", server.server_port))
                sock.sendall(b"GET /assets/large.bin HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
                start = time.monotonic()
                while chunk := sock.recv(64 * 1024):
                    received += chunk
                    time.sleep(max(0, start + len(received) / rate - time.monotonic()))
        self.assertEqual(len(received.partition(b"\r\n\r\n")[2]), len(data))

    def test_a_silent_tls_client_is_dropped_without_blocking_others(self):
        openssl = shutil.which("openssl")
        if not openssl:
            self.skipTest("openssl is needed to create a throwaway certificate")
        keys = tempfile.TemporaryDirectory()  # Outside the build, so the key is never served.
        self.addCleanup(keys.cleanup)
        cert, key = Path(keys.name) / "cert.pem", Path(keys.name) / "key.pem"
        subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                        "-keyout", str(key), "-out", str(cert)], check=True, capture_output=True)
        servers = []

        class Capture(serve.ThreadingHTTPServer):
            def serve_forever(self, poll_interval=.5):
                servers.append(self)  # Keep the CLI's server and run it in a thread below.

        with mock.patch("http.server.ThreadingHTTPServer", Capture):
            cli = self.run_cli(["--port", "0", "--cert", str(cert), "--key", str(key)])
        server = servers[0]
        thread = threading.Thread(target=serve.ThreadingHTTPServer.serve_forever, args=(server, .01))
        errors = io.StringIO()
        with mock.patch.object(cli["Handler"], "timeout", 1), contextlib.redirect_stderr(errors):
            thread.start()
            silent = socket.create_connection(("127.0.0.1", server.server_port), timeout=3)
            try:
                client = ssl.create_default_context(cafile=str(cert))
                connection = http.client.HTTPSConnection("127.0.0.1", server.server_port, timeout=3, context=client)
                connection.request("GET", "/")
                response = connection.getresponse()
                self.assertEqual((response.status, response.read()), (200, self.files["index.html"]))
                connection.close()
                self.assertEqual(silent.recv(1), b"")  # The handshake is bounded by the timeout.
                with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as plain:
                    plain.sendall(b"GET / HTTP/1.0\r\n\r\n")
                    with contextlib.suppress(ConnectionError):
                        while plain.recv(1024):
                            pass
            finally:
                silent.close()
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)
        self.assertEqual(errors.getvalue(), "")  # A failed handshake writes no address or traceback.

    def test_cli_defaults_to_loopback(self):
        with mock.patch("http.server.ThreadingHTTPServer") as factory:
            self.run_cli([])
            self.assertEqual(factory.call_args.args[0], ("127.0.0.1", 4173))

    def test_programmatic_server_refuses_a_non_loopback_bind(self):
        with mock.patch.object(serve, "ThreadingHTTPServer") as factory:
            with self.assertRaisesRegex(ValueError, "only binds to loopback"):
                serve.make_server(self.root, "0.0.0.0", 0, self.revision)
            factory.assert_not_called()

    def test_cli_refuses_lan_and_incomplete_tls_options_before_binding(self):
        for options in [["--bind", "0.0.0.0"],
                        ["--bind", "0.0.0.0", "--cert", "lab-cert.pem", "--key", "lab-key.pem"],
                        ["--cert", "lab-cert.pem"], ["--key", "lab-key.pem"]]:
            with self.subTest(options=options), mock.patch("http.server.ThreadingHTTPServer") as factory:
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as outcome:
                    self.run_cli(options)
                self.assertEqual(outcome.exception.code, 2)
                factory.assert_not_called()

    def test_optional_tls_explicitly_requires_at_least_tls_12(self):
        context = SimpleNamespace(minimum_version=ssl.TLSVersion.MINIMUM_SUPPORTED,
                                  load_cert_chain=mock.Mock(), wrap_socket=mock.Mock())
        with mock.patch("http.server.ThreadingHTTPServer"), mock.patch("ssl.SSLContext", return_value=context) as factory:
            self.run_cli(["--cert", "lab-cert.pem", "--key", "lab-key.pem"])
        factory.assert_called_once_with(ssl.PROTOCOL_TLS_SERVER)
        self.assertEqual(context.minimum_version, ssl.TLSVersion.TLSv1_2)
        context.load_cert_chain.assert_called_once_with(Path("lab-cert.pem"), Path("lab-key.pem"))
        self.assertTrue(context.wrap_socket.call_args.kwargs["server_side"])


if __name__ == "__main__":
    unittest.main()
