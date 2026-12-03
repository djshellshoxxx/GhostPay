# Device lab #790 finishing round — 2026-12-03

Worker W-I, assigned by the lead (package D7a, option A). Branch `fix/device-lab-790-finish-20261203` from
base `c76219082`. It carries #790's three own commits (`5dacc4fe`, `8fbff158`, `c3602a9c`) cherry-picked with no
merges from main, then one finishing commit. `docs/ai/ACTIVE_WORK.md` conflicted with the base only through
additive entries, and both sides were kept. #790 contains #783, which the lead closes as superseded when #790 merges.

## What blocked #790

- Conflict with main on `docs/ai/ACTIVE_WORK.md`. Fixed by keeping both sides, which is the rule for additive entries.
- CI on #790 head `c3602a9c`: every check run was green, so there were no CI failures to fix.
- Open review comment (owner QA comment on #790): in bundled mode the build was read twice, once for the digest
  precheck and once for serving. A rebuild between the two reads served bytes whose digest differed from the one
  accepted. Fixed below (F1).
- `test_serve.py` was not run by any workflow. It now runs as the `server-tests` job (F8).

## Security review of `tools/device-compatibility/serve.py`

Scope: the snapshot server and its callers `native.py` and `run.py`. Threat model: the lab serves a public lean
build, for QA only, on loopback by default, or on a LAN with operator TLS. The assets to protect are the integrity
of the served snapshot against its reported digest, the operator machine's other files, and the TLS key.

| # | Finding | Severity | Status | Evidence |
|---|---|---|---|---|
| F1 | Bundled mode read the build twice (CLI `build_id` precheck, then `make_server`), and `native.py`/`run.py` read it up to three times. A rebuild between reads served bytes that did not match the reported or accepted digest. | Medium (evidence integrity) | Fixed | `make_server(expected_digest=)` checks the one in-memory capture before binding. Callers report `server.identity`. Tests: `test_bundled_cli_serves_exactly_the_capture_it_checked` (one capture; the rebuild lands after it), `test_bundled_cli_rejects_a_changed_bundle_before_binding`, `test_expected_digest_is_checked_on_the_served_capture_before_binding` |
| F2 | Bind scope was enforced only in the CLI, by string match. `make_server` accepted any host, and `::1`/`127.0.0.2` were treated inconsistently. | Medium | Fixed | `make_server` refuses any non-IPv4-loopback host unless `allow_lan`, which the CLI sets only with `--cert`. `localhost` binds `127.0.0.1`. Tests: `test_library_refuses_non_loopback_binds_without_explicit_lan_tls`, `test_loopback_names_bind_to_the_ipv4_loopback_address`, `test_cli_requires_tls_for_any_non_loopback_bind`, plus the existing CLI tests |
| F3 | DNS rebinding: any web page could rebind its name to 127.0.0.1 and read the lab origin. | Low (the content is a public build, but the QA identity and page are exposed) | Fixed | A loopback server answers only `127.0.0.1`/`localhost` (optionally `:port`), else 421. Test: `test_loopback_server_answers_only_its_own_origin` |
| F4 | TLS handshake ran in `accept()` (`do_handshake_on_connect=True`) with no timeout, so one silent LAN client blocked all others. | Low (LAN DoS) | Fixed | Handshake deferred to the worker thread. `Handler.timeout = 10` s. Threads are daemons. Tests: `test_a_silent_tls_client_cannot_block_other_clients` (real throwaway cert), `test_idle_connections_time_out`, `test_cli_prints_only_the_local_url` |
| F5 | Path traversal | None found | Guarded | Requests are an exact lookup into the in-memory map captured at start. No per-request disk access. Dotfiles and backslash names are excluded, and symlinks are refused at capture. Test: `test_traversal_and_encoded_paths_never_leave_the_captured_snapshot` (27 raw request targets, including `%2e%2e`, `%2f`, `%5c`, NUL, absolute form and dotfiles; also non-GET returns 501), `test_symbolic_links_in_the_build_are_refused_before_binding`. These passed before the change too: they are regression guards, not red-first. |
| F6 | Secret or metadata logging | None found | Guarded | `log_message` is silent, `send_error` routes through it, and stdout carries only the URL. The key path and query strings never appear. Tests: `test_requests_and_errors_are_never_logged`, `test_cli_prints_only_the_local_url` |
| F7 | MIME sniffing of `application/octet-stream` assets | Info | Fixed | `X-Content-Type-Options: nosniff`. Test: `test_served_files_are_not_mime_sniffed` |
| F8 | The server tests ran in no CI job | Process | Fixed | `server-tests` job (sparse checkout, about 1 s). The `native` lanes need it. |
| F9 | Unbounded worker threads and unbounded snapshot size (read into memory) | Info | Accepted | The operator chooses the build. A LAN server sits on a trusted lab network with operator TLS. Documented, not changed. |

## Workflow (D-CI2 d2)

`.github/workflows/device-compatibility.yml` triggers on `workflow_dispatch`, plus `pull_request` filtered to
`tools/device-compatibility/**` and the workflow itself. It has no `push` trigger. It now also has:

- `concurrency` with `cancel-in-progress: true`;
- `permissions: contents: read`;
- all actions SHA-pinned (`bash scripts/check-actions-pinned.sh`: 127 references OK).

## Evidence

- Red-first: the new test file was run against the pre-change sources. It gave 17 failures and 6 errors, and the
  traversal and logging guards passed as expected. Three of the errors are missing-API (`enable_tls`, `identity`,
  `expected_digest`) rather than a behavioural failure. The old TLS path visibly used the default
  `do_handshake_on_connect=True`.
- After the change: 24 of 24 pass on Python 3.9, 3.11, 3.12 and 3.13, using only the standard library and loopback.
- Not run here: native browser lanes (Windows/macOS hosted) and CodeQL. The earlier donor CodeQL gate noted in
  ACTIVE_WORK remains to be observed on the resulting PR head.
