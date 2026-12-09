"""Ordinary local fixture checks for the compatibility server (stdlib only)."""
import contextlib
import hashlib
import http.client
import io
import json
from pathlib import Path
import os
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


class Fixture:
    """A temporary synthetic build; no network beyond loopback."""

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
    def running_server(self):
        server = serve.make_server(self.root, "127.0.0.1", 0, self.revision)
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

    def run_cli(self, extra):
        args = [str(serve.HERE / "serve.py"), "--build", str(self.root), "--revision", self.revision, *extra]
        with mock.patch("sys.argv", args), contextlib.redirect_stdout(io.StringIO()):
            runpy.run_path(str(serve.HERE / "serve.py"), run_name="__main__")


class SnapshotServerTests(Fixture, unittest.TestCase):
    def test_root_and_qa_pages_keep_their_routes(self):
        with self.running_server() as server:
            for route in ["/", "/?compat=1", "/index.html", "/help.html"]:
                with self.subTest(route=route):
                    status, headers, data = self.get(server, route)
                    self.assertEqual(status, 200)
                    self.assertEqual(headers["Content-Type"], "text/html")
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    self.assertEqual(headers["Referrer-Policy"], "no-referrer")
                    self.assertEqual(headers["Content-Security-Policy"],
                                     "connect-src 'self'; frame-ancestors 'none'; form-action 'none'")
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
        with self.running_server() as server:
            (self.root / "assets/main.js").write_text("changed after server startup")
            self.assertEqual(self.get(server, "/assets/main.js")[2], self.files["assets/main.js"])
            status, headers, body = self.get(server, "/qa/build.json")
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Type"], "application/json")
            self.assertEqual(json.loads(body), {"source": self.revision, "tree_sha256": original_id})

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

    def test_cli_defaults_to_loopback(self):
        with mock.patch("http.server.ThreadingHTTPServer") as factory:
            self.run_cli([])
            self.assertEqual(factory.call_args.args[0], ("127.0.0.1", 4173))

    def test_cli_refuses_plain_lan_and_incomplete_tls_options_before_binding(self):
        for options in [["--bind", "0.0.0.0"], ["--cert", "lab-cert.pem"], ["--key", "lab-key.pem"]]:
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


class HardeningTests(Fixture, unittest.TestCase):
    """Path traversal, bind scope, origin pinning, single capture, TLS and logging."""

    def raw_get(self, server, target, host=None):
        """Send a request line verbatim (http.client normalises some targets)."""
        host = host if host is not None else f"127.0.0.1:{server.server_port}"
        with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as sock:
            sock.sendall(f"GET {target} HTTP/1.0\r\nHost: {host}\r\n\r\n".encode("latin-1"))
            chunks = []
            while chunk := sock.recv(65536):
                chunks.append(chunk)
        response = b"".join(chunks)
        return int(response.split(b" ", 2)[1]), response

    def test_traversal_and_encoded_paths_never_leave_the_captured_snapshot(self):
        (self.root / ".env").write_text("TOKEN=fixture-not-a-secret")
        (self.root / "assets/.hidden").write_text("dotfile")
        outside = (serve.HERE / "serve.py").read_bytes()
        targets = [
            "/../serve.py", "/%2e%2e/serve.py", "/%2E%2E/%2E%2E/serve.py", "/..%2fserve.py",
            "/..%5cserve.py", "/%5c..%5cserve.py", "/qa/../serve.py", "/qa/%2e%2e/serve.py",
            "/qa/..%2fserve.py", "/assets/../../serve.py", "/assets/..%2f..%2fserve.py",
            "//etc/passwd", "/etc/passwd", "/.env", "/%2eenv", "/assets/.hidden", "/assets%2f.hidden",
            "/index.html%00.js", "/assets/main.js%00", "/assets/./main.js", "/assets//main.js",
            "/ASSETS/main.js", "http://127.0.0.1/../serve.py", "/qa/../../tools/device-compatibility/serve.py",
            "/qa/build.json/..", "/qa", "/assets",
        ]
        with self.running_server() as server:
            for target in targets:
                with self.subTest(target=target):
                    status, response = self.raw_get(server, target)
                    self.assertEqual(status, 404)
                    self.assertNotIn(b"TOKEN=", response)
                    self.assertNotIn(outside[:200], response)
            # Only GET exists; other methods cannot reach files either.
            connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
            connection.request("POST", "/index.html", body=b"x")
            self.assertEqual(connection.getresponse().status, 501)
            connection.close()

    def test_symbolic_links_in_the_build_are_refused_before_binding(self):
        try:
            os.symlink(serve.HERE / "serve.py", self.root / "assets/link.js")
        except (OSError, NotImplementedError):
            self.skipTest("Symbolic links are unavailable on this host")
        with mock.patch.object(serve, "ThreadingHTTPServer") as factory:
            with self.assertRaisesRegex(ValueError, "symbolic links"):
                serve.make_server(self.root, "127.0.0.1", 0, self.revision)
            factory.assert_not_called()

    def test_library_refuses_non_loopback_binds_without_explicit_lan_tls(self):
        for host in ["0.0.0.0", "", "192.168.1.20", "10.0.0.5", "::", "::1", "example.test", "localhost.example"]:
            with self.subTest(host=host), mock.patch.object(serve, "ThreadingHTTPServer") as factory:
                with self.assertRaisesRegex(ValueError, "LAN serving requires HTTPS"):
                    serve.make_server(self.root, host, 0, self.revision)
                factory.assert_not_called()
        with mock.patch.object(serve, "ThreadingHTTPServer") as factory:
            serve.make_server(self.root, "0.0.0.0", 0, self.revision, allow_lan=True)
            self.assertEqual(factory.call_args.args[0], ("0.0.0.0", 0))

    def test_loopback_names_bind_to_the_ipv4_loopback_address(self):
        for host, bound in [("127.0.0.1", "127.0.0.1"), ("localhost", "127.0.0.1"), ("127.0.0.2", "127.0.0.2")]:
            with self.subTest(host=host), mock.patch.object(serve, "ThreadingHTTPServer") as factory:
                factory.return_value.server_port = 4173
                server = serve.make_server(self.root, host, 4173, self.revision)
                self.assertEqual(factory.call_args.args[0], (bound, 4173))
                self.assertIn("localhost:4173", server.allowed_hosts)

    def test_cli_requires_tls_for_any_non_loopback_bind(self):
        for bind in ["", "::", "::1", "192.168.1.20", "lab.example"]:
            with self.subTest(bind=bind), mock.patch("http.server.ThreadingHTTPServer") as factory:
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as outcome:
                    self.run_cli(["--bind", bind])
                self.assertEqual(outcome.exception.code, 2)
                factory.assert_not_called()

    def test_loopback_server_answers_only_its_own_origin(self):
        with self.running_server() as server:
            port = server.server_port
            for host in [f"127.0.0.1:{port}", f"localhost:{port}", "127.0.0.1", "LOCALHOST:%d" % port]:
                with self.subTest(host=host):
                    self.assertEqual(self.raw_get(server, "/", host)[0], 200)
            for host in ["attacker.example", f"attacker.example:{port}", f"127.0.0.1:{port + 1}",
                         f"127.0.0.1.attacker.example:{port}", ""]:
                with self.subTest(host=host):
                    status, response = self.raw_get(server, "/", host)
                    self.assertEqual(status, 421)
                    self.assertNotIn(self.files["index.html"], response)

    def test_a_request_with_more_than_one_host_header_is_rejected(self):
        # RFC 9112 section 3.2: more than one Host field is a 400, so a proxy and this server cannot
        # disagree about which origin a request targets.
        with self.running_server() as server:
            port = server.server_port
            for hosts in [[f"127.0.0.1:{port}", "attacker.example"], ["attacker.example", f"127.0.0.1:{port}"],
                          [f"127.0.0.1:{port}", f"127.0.0.1:{port}"]]:
                with self.subTest(hosts=hosts):
                    with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
                        fields = "".join(f"Host: {h}\r\n" for h in hosts)
                        sock.sendall(f"GET / HTTP/1.0\r\n{fields}\r\n".encode("latin-1"))
                        response = b"".join(iter(lambda: sock.recv(65536), b""))
                    self.assertEqual(int(response.split(b" ", 2)[1]), 400)
                    self.assertNotIn(self.files["index.html"], response)

    def test_served_files_are_not_mime_sniffed(self):
        with self.running_server() as server:
            self.assertEqual(self.get(server, "/assets/sample.bin")[1]["X-Content-Type-Options"], "nosniff")

    def test_expected_digest_is_checked_on_the_served_capture_before_binding(self):
        good = serve.build_id(self.root)
        with mock.patch.object(serve, "ThreadingHTTPServer") as factory:
            with self.assertRaisesRegex(ValueError, "digest changed"):
                serve.make_server(self.root, "127.0.0.1", 0, self.revision, expected_digest="0" * 64)
            factory.assert_not_called()
            server = serve.make_server(self.root, "127.0.0.1", 0, self.revision, expected_digest=good)
        self.assertEqual(dict(server.identity), {"source": self.revision, "tree_sha256": good})

    def bundled_copy(self, mutate_on_second_capture=False):
        """A copy of the tool with the fixture as its bundled snapshot."""
        tool = Path(self.temp.name) / "tool"
        shutil.copytree(serve.HERE / "web", tool / "web")
        shutil.copy2(serve.HERE / "serve.py", tool / "serve.py")
        shutil.copytree(self.root, tool / "snapshot", ignore=shutil.ignore_patterns("tool"))
        (tool / "snapshot-id.json").write_text(json.dumps(
            {"source": self.revision, "tree_sha256": serve.build_id(tool / "snapshot")}))
        return tool

    def run_bundled_cli(self, tool):
        real_rglob = Path.rglob
        captures = []

        def counting_rglob(path, pattern):
            if path.resolve() == (tool / "snapshot").resolve():
                captures.append(path)
                if len(captures) == 2:  # A rebuild lands between a check and the served capture.
                    (tool / "snapshot/assets/main.js").write_text("rebuilt between captures")
            return real_rglob(path, pattern)

        with mock.patch("sys.argv", [str(tool / "serve.py")]), mock.patch.object(Path, "rglob", counting_rglob), \
                mock.patch("http.server.ThreadingHTTPServer") as factory, contextlib.redirect_stdout(io.StringIO()):
            globals_ = runpy.run_path(str(tool / "serve.py"), run_name="__main__")
        return captures, factory, globals_

    def test_bundled_cli_serves_exactly_the_capture_it_checked(self):
        tool = self.bundled_copy()
        captures, factory, globals_ = self.run_bundled_cli(tool)
        self.assertEqual(len(captures), 1, "the bundle must be read once, then served from memory")
        factory.assert_called_once()
        served = factory.return_value
        self.assertEqual(served.routes["/assets/main.js"][0], self.files["assets/main.js"])
        self.assertEqual(served.identity["tree_sha256"],
                         json.loads((tool / "snapshot-id.json").read_text())["tree_sha256"])

    def test_bundled_cli_rejects_a_changed_bundle_before_binding(self):
        tool = self.bundled_copy()
        (tool / "snapshot/assets/main.js").write_text("tampered")
        with mock.patch("sys.argv", [str(tool / "serve.py")]), mock.patch("http.server.ThreadingHTTPServer") as factory, \
                contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as outcome:
            runpy.run_path(str(tool / "serve.py"), run_name="__main__")
        self.assertEqual(outcome.exception.code, 2)
        factory.assert_not_called()

    def test_requests_and_errors_are_never_logged(self):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), self.running_server() as server:
            self.get(server, "/index.html?token=fixture-query-value")
            self.get(server, "/missing?token=fixture-query-value")
            self.raw_get(server, "/", "attacker.example")
            with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as sock:
                sock.sendall(b"NOT-HTTP\r\n\r\n")
                sock.recv(1024)
        self.assertEqual(stderr.getvalue(), "")

    def test_cli_prints_only_the_local_url(self):
        output = io.StringIO()
        args = [str(serve.HERE / "serve.py"), "--build", str(self.root), "--revision", self.revision,
                "--cert", "lab-cert.pem", "--key", "private-lab-key.pem", "--bind", "0.0.0.0"]
        context = SimpleNamespace(minimum_version=None, load_cert_chain=mock.Mock(), wrap_socket=mock.Mock())
        with mock.patch("sys.argv", args), mock.patch("http.server.ThreadingHTTPServer") as factory, \
                mock.patch("ssl.SSLContext", return_value=context), contextlib.redirect_stdout(output):
            factory.return_value.server_port = 8443
            runpy.run_path(str(serve.HERE / "serve.py"), run_name="__main__")
        self.assertEqual(output.getvalue(), "Open https://0.0.0.0:8443/qa/\n")
        self.assertFalse(context.wrap_socket.call_args.kwargs["do_handshake_on_connect"])

    def test_a_silent_tls_client_cannot_block_other_clients(self):
        openssl = shutil.which("openssl")
        if not openssl:
            self.skipTest("openssl is needed to create a throwaway certificate")
        cert, key = Path(self.temp.name) / "cert.pem", Path(self.temp.name) / "key.pem"
        subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                        "-keyout", str(key), "-out", str(cert)], check=True, capture_output=True)
        server = serve.make_server(self.root, "127.0.0.1", 0, self.revision)
        serve.enable_tls(server, cert, key)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01})
        thread.start()
        silent = socket.create_connection(("127.0.0.1", server.server_port), timeout=3)
        try:
            time.sleep(.1)  # Let the server accept the silent connection first.
            client = ssl.create_default_context(cafile=str(cert))
            connection = http.client.HTTPSConnection("127.0.0.1", server.server_port, timeout=3, context=client)
            connection.request("GET", "/")
            response = connection.getresponse()
            self.assertEqual((response.status, response.read()), (200, self.files["index.html"]))
            connection.close()
        finally:
            silent.close()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_idle_connections_time_out(self):
        self.assertLessEqual(serve.Handler.timeout, 10)
        with mock.patch.object(serve.Handler, "timeout", .2), self.running_server() as server:
            with socket.create_connection(("127.0.0.1", server.server_port), timeout=3) as sock:
                self.assertEqual(sock.recv(1), b"")  # The server closes the idle connection.


if __name__ == "__main__":
    unittest.main()
