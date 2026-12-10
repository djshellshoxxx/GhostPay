# Tor Browser journal restart

This is an immutable replay of C07 at Git commit `eae5cbe2b692a185013ee1c63be5e0ae4cdc959c`. It checks the exact lean web artifact, including files whose build metadata omitted the Git commit. The checkout must contain that candidate and its built `apps/web/dist` directory. A different tree digest stops the replay. The run uses Linux x86-64, Node 22 or newer, Git, tar and xz.

Place the upstream `tor-browser-linux-x86_64-16.0.4.tar.xz` and `geckodriver-linux-x86_64-16.0.4.tar.xz` together in a local directory. The runner verifies both archive digests before extracting them into a disposable directory. Every launch uses the same fresh profile, a loopback-only SOCKS observer and a synthetic onion origin serving the unmodified web build. The runner checks Standard security level, private browsing, resist-fingerprinting and proxy settings in both processes.

The local repository selected by `C07_HARNESS_REPO` must contain Git object `3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0`. It defaults to the candidate checkout. Four test-only modules are read directly from that pinned object. [Pinned GhostPay Tor Browser helpers](https://github.com/djshellshoxxx/GhostPay/tree/3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0/scripts/qa/tor-privacy/lib)

```sh
node scripts/qualification/c07/tor/run.mjs /path/to/candidate /path/to/archives /tmp/c07-tor-result.json
```

The test seeds two synthetic preexisting records in legacy session storage and opens the actual Pay view. It verifies migration to IndexedDB, disconnected masking, and mirror restoration within one session. It then exits Tor Browser cleanly and checks both records in a second browser process using the same profile. No wallet, extension, live Tor circuit, RPC provider or chain participates. SOCKS counts describe the local observer.

Exit code 0 requires all five checks. Exit code 1 reports a completed negative qualification. Exit code 2 indicates an invalid fixture or incomplete execution. The destination must be new. The JSON report contains coarse outcomes, resource digests, counters and browser settings.

The recorded run passed four checks and failed same-profile restart in 9.366 seconds, including local setup. Tor Browser 16.0.4 (Gecko 153.9.0) exited cleanly on both launches. Before restart, IndexedDB held both synthetic attempts. After restart, the Pay view initialized an empty journal. [Recorded observations](results-eae5cbe2.json)
