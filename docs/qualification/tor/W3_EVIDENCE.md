# W3 evidence: independent offline recovery qualification

Worker W3, branch `tor/w3-offline-recovery`, base PR #1004 head `5895750ddc2bb561e2fc284cd942875dd07e106f`.
The results and the runbook are in [RECOVERY_QUALIFICATION.md](RECOVERY_QUALIFICATION.md). This file records, for each
acceptance criterion, the exact command, the counts, the result and what is UNVERIFIED.

None of this is Tor Browser evidence. Every observation is from Node 22 on Linux, Chromium 158 on Linux, or static analysis,
with the network denied by `unshare -rn` and traced by `strace -f`.

Round 1 is everything down to "Evidence for the tests themselves" and describes the branch at `6a431d2`. Round 2, written after the
independent review W5 made of that branch, is the last section: it fixes or re-labels the gaps below and its numbers
supersede the Round 1 numbers (reader SHA-256, test totals, the five TODO tests). Where a Round 1 statement is no longer true it
carries a pointer to Round 2.

## Environment and the recorded run

| Item | Value |
|---|---|
| Code under test | commit `350fcd5f542fcadc51f10205c24143d2152ebd0c` (tests and harness; this document was committed afterwards) |
| Node | v22.23.5 |
| Chromium | Google Chrome for Testing 158.0.8127.88 (`/opt/pw-browsers/chromium`) |
| strace | 6.8 |
| unshare | util-linux 2.39.3, `unshare -rn` available (network namespace with no usable interface) |
| Kernel | 6.18.44-fc-v2641 |
| Reader build | 430228 bytes, SHA-256 `a49b3400f376e854b0a6a77af7e380f95980a197dd2116c935a719cc93b201ae` (identical in every build in this work, IND-02) |
| Fixture seed of the recorded run | `9fafb7891751` (random per run; replay a seeded failure with `W3_SEED=<seed>`) |
| New dependencies | none; `package.json` and `package-lock.json` untouched (`typescript`, `viem`, `@playwright/test` and `vite` are existing repository dependencies) |

Setup: `npm ci --ignore-scripts` exit 0, `npm run build:libs` exit 0.

Command:

```sh
GHOSTPAY_CHROMIUM=/opt/pw-browsers/chromium PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
  node scripts/qualification/tor-recovery/run.mjs --out /tmp/w3-final-run3
```

Result: exit 0, `result: OK`.

| Suite | Tests | Pass | Fail | TODO (gap, executed and reported) | Wall |
|---|---|---|---|---|---|
| lib (13 files: harness self-tests) | 72 | 72 | 0 | 0 | 37.4 s |
| scenarios.journal | 9 | 7 | 0 | 2 | 21.6 s |
| scenarios.journal.faults | 6 | 6 | 0 | 0 | 29.7 s |
| scenarios.keys | 13 | 12 | 0 | 1 | 43.8 s |
| independence | 6 | 6 | 0 | 0 | 5.5 s |
| secret-hygiene | 6 | 6 | 0 | 0 | 11.1 s |
| offline-separation | 3 | 3 | 0 | 0 | 5.7 s |
| native-kit | 3 | 3 | 0 | 0 | 7.1 s |
| guidance | 6 | 4 | 0 | 2 | 2.2 s |
| Total | 124 | 119 | 0 | 5 | |

Zero skipped, zero cancelled. The runner also scanned its own logs and evidence records for the 20 fixture canaries
(passphrases, master keys, payment keys, record values): 0 hits. 44 evidence records were written.

The five TODO tests are known gaps that fail on purpose and are reported by name:
SC-05b (G1), SC-D1 (D1), SC-05k-G2 (G2), GUID-02 (G3), GUID-04 (G4). They are not hidden or skipped; each carries the owner's
proposed change as its reason.

Regression at the same commit (existing suites, unchanged): `node --test --test-concurrency=1 tools/payment-journal-reader/test.mjs
scripts/recovery/stealth-export-recover.test.mjs scripts/recovery/seller-keystore-recover.test.mjs
scripts/recovery/seller-keystore-recover.fuzz.test.mjs`: 47 tests, 47 pass, 0 fail.
`node scripts/agent/affected.mjs --base 5895750...`: 0 affected workspaces (only unmapped script and docs paths), so no
workspace typecheck, lint, coverage or `apps/web` test applies; none was run. `bash scripts/scan-secrets.sh`: "OK: no committed
env files or key material found."

## B3.1 Scenario suite (P0)

Commands: `node --test --test-concurrency=1 scripts/qualification/tor-recovery/scenarios.journal.test.mjs
scripts/qualification/tor-recovery/scenarios.journal.faults.test.mjs scripts/qualification/tor-recovery/scenarios.keys.test.mjs`.
Counts: 9 + 6 + 13 tests, 25 pass, 0 fail, 3 TODO.

| Required scenario | Where | Result |
|---|---|---|
| Complete storage loss | SC-01 (journal reader), SC-01k (script) | Pass. Profile deleted; the same file and passphrase reopen 3 records identically. The script recovers all 4 vector payment keys in a fresh HOME. |
| Restart | SC-02, SC-02k | Pass (same profile, new process). |
| New Identity | SC-03, SC-03k | Pass as an emulation (profile state removed). The real New Identity is UNVERIFIED. |
| New install | SC-04, SC-04k | Pass (new profile and home, reader copied to another path). Script runs took 487 to 580 ms across SC-01k to SC-04k. |
| Missing wallet records | SC-05, SC-05k, SC-06k | Pass. Empty, older and newer journals (0, 1, 3 records) show exactly their plaintext. Selected (3 of 4), single (1 of 4) and understated "all-discovered" (1 of 4) key exports decode and cannot reveal what they omit; the master key plus announcements recovers all 4. No forbidden claim wording (complete, latest, verified, safe to pay and similar) on the page or in script output. |
| Outdated export | SC-06 | Pass. An older authentic export opens with the identical status line. Nothing in the file or page proves freshness. |
| Wrong password: no oracle, bounded cost | SC-07, SC-07b, SC-07c | Pass. 12 failure classes give one generic refusal. Script: a wrong passphrase and tampering give the identical one-line refusal with empty stdout (390 ms and 394 ms, against 426 ms for success); hostile `N`, `r`, `p` and an unknown version are refused in 53 to 74 ms at under 50 MB, before any key derivation; peak RSS of a real attempt 183912 kB. Reader timing: median 81 ms for non-journal-shaped files against 566 ms for files that reach the key derivation, maximum 666 ms. That reveals file shape, not passphrase correctness. No rate limit exists (the tools are offline); the brake is one scrypt N=2^17 r=8 p=1 per attempt. A passphrase on argv is a usage error and not echoed; passphrase environment variables are ignored. |
| Corrupted: bit flip, truncation | SC-08, SC-08k | Pass. Journal: 40 seeded mutations (flip, truncate, append, prefix change, insert, drop), 40 refused, 0 accepted, the application library and an independent decoder agree on every one (driven in Node, not through the page). Keystore: 2006 single-character changes and truncations, 2006 refused (1326 `invalidFile`, 679 `wrongPassphraseOrModified`, 1 `unsupportedVersion`), 0 accepted. |
| Incomplete authenticated inventory | SC-09, SC-09k | The premise does not exist. The journal plaintext is two lists with a closed set of record fields (export sizes: empty 160, older 666, newer 2030 characters); the keystore holds three keys; spec 18 `scope` and `count` are exporter statements. Tested what does exist and reported that no inventory can prove completeness. |
| Interrupted recovery | SC-10, SC-10k | Pass. Browser killed 250 ms into decryption: no result line; 131 files and 2746187 bytes of profile and temp scanned, no canary; 9 leftover processes reaped; a rerun shows the full evidence. Script: 10 kills (0 to 900 ms, SIGKILL and SIGTERM): 7 landed before completion with 0 bytes on stdout, 3 completed with the full 2656-byte result; no file created; rerun byte-identical. |
| Duplicate attempts | SC-11, SC-11k | Pass. Repeated and alternating opens are idempotent; a later open replaces, never merges. Script: 3 sequential and 3 concurrent runs gave one output; input hash unchanged. |
| Separate computer | SC-12, SC-12k | Pass as an emulation on the same machine: 1603 browser file accesses traced, none under the repository, the main checkout or the invoking user's config; the script ran from a folder holding only the script, the two packages and the keystore under Node's permission model, with a control run proving the check sees repository reads. A second physical computer is UNVERIFIED. |
| No internet | IND-03, IND-05, every scenario | Pass. All runs inside `unshare -rn`; strace recorded 0 non-local socket attempts (reader: 11 local socket calls, 0 inet sockets; script: 0 socket calls). |

Defects and gaps found by this suite (not fixed; the paths belong to other PRs):

- D1 (medium, recovery availability): a saved journal copy with a trailing LF, trailing CRLF, a leading space or upper-case hex
  is refused with the generic message. SC-D1b pins the current behaviour; SC-D1 (TODO) states the wanted behaviour.
  (Round 2: fixed by a stacked patch for #1004.)
- G1 (low): the reader page never says an export may be older or incomplete (SC-05b, TODO). (Round 2: fixed by a stacked patch.)
- G2 (low): the script prints `all-discovered` without saying it is the exporter's statement (SC-05k-G2, TODO).
- G3 (low to medium): the static help reachable at Safest does not name the offline recovery route (GUID-02, TODO).
- G4 (medium for Safest users): the reader has no `<noscript>` notice, so with scripting off it renders and does nothing,
  silently (GUID-04, TODO; observed in Chromium with JavaScript disabled in GUID-03). (Round 2: fixed by a stacked patch.)

Harness defects found and fixed while qualifying (the suite that exposed each one now covers it):

- The SC-10 interruption kill missed in 3 of 4 whole-file runs. Root cause (measured): the progress marker was printed after the
  click returned, decryption runs on the page's main thread so the click returns with about 160 ms of work left, and the kill
  delay is 250 ms. The marker is now printed before the click; 6 of 6 whole-file runs pass. Not a product defect.
- A snapshot of a Chromium profile crashed on a leftover socket after a kill; non-regular files are now snapshotted as `special`.
- Child processes forked by Chromium without `execve` were not attributed to the browser in the strace parser; fork, clone and
  clone3 are now followed.
- A resumed strace line with padded spacing was misparsed; the result is now matched with a regular expression.
- A required, empty passphrase field blocks form submission in the browser, so no status is ever written; the driver gained a
  no-settle mode and the assertion checks "no status, no records".

## B3.2 Independence proof (P0)

Command: `node --test --test-concurrency=1 scripts/qualification/tor-recovery/independence.test.mjs`. 6 tests, 6 pass.

| Test | Evidence |
|---|---|
| IND-01 | Built reader: 0 external references, 0 network APIs (fetch, XHR, WebSocket, EventSource, workers, beacon, service worker, dynamic import, eval, `new Function`), 0 URL strings, 0 CSP problems. The CSP is `default-src 'none'` with the one inline script and style pinned by hash, and both hashes match; `connect-src`, `form-action` and `base-uri` are `'none'`; one inline script. Of the storage APIs the bundle names only `localStorage` and `sessionStorage` (unreachable accessor code); the runtime probe (IND-03, HYG-04) records no access. |
| IND-02 | A second build is byte-identical: 430228 bytes, same SHA-256. |
| IND-03 | Reader copied alone into an empty directory and opened from `file://` in Chromium inside `unshare -rn` with `strace -f -e trace=network,file` (12810 traced lines): 0 external socket attempts, 0 inet sockets, 11 local socket calls, one request (the `file://` page itself), 0 failed requests, storage probe empty, and `localStorage`, `sessionStorage` and IndexedDB empty afterwards. |
| IND-04 | The script imports exactly `node:crypto`, `node:fs`, `node:url`, `@noble/curves/secp256k1.js`, `@noble/hashes/sha3.js`, `@noble/hashes/utils.js`: no banned module (net, http, https, http2, dns, dgram, tls, child_process, worker_threads, cluster, inspector, vm, repl), no computed import, no network global, no `process.env`, no binding access. The 42 vendored JavaScript files (846641 bytes) of `@noble/curves` and `@noble/hashes` 2.4.0 are clean under the same scan. |
| IND-05 | The script run from a folder holding only the kit under `unshare -rn` and `strace -f -e trace=network,file`: 0 socket calls of any kind. |
| IND-06 | Control: a deliberate `connect` to 192.0.2.1:443 in the same sandbox returns `ENETUNREACH` and is listed as 1 external attempt by the trace. |

No CDN, hosted site or browser-storage dependency: the reader is a single file; the script needs only Node and two packages.
UNVERIFIED: that Tor Browser behaves the same from `file://` (its network stack and script policy differ from Chromium's).

## B3.3 Secret hygiene (P0)

Command: `node --test --test-concurrency=1 scripts/qualification/tor-recovery/secret-hygiene.test.mjs`. 6 tests, 6 pass.

Canaries: 20 for the script runs and 21 for the reader (passphrases, master and signing keys, payment private keys, journal
record values), scanned in utf8, utf16le, hex, base64 at three alignments, URL-encoded and JSON-escaped forms.

| Test | Result |
|---|---|
| HYG-00 | Control. All four revealed payment keys are found on stdout (descriptor 1, not a file); a planted write of a canary into a file is found by both the trace scan and the directory scan. |
| HYG-01 | Script default run: 0 hits in stdout, stderr, file write payloads (strace `-y`; 6 write events, 0 to files, 0 truncated) and HOME, TMPDIR and cwd after the run. Ownership is reported without any key. |
| HYG-02 | `--reveal-private-keys`: the 4 payment keys on stdout only; the passphrase, master keys, signing key and record values nowhere; output keys limited to public fields. |
| HYG-03 | Failure paths (wrong passphrase, tampered ciphertext, path is a directory, file missing; statuses 1, 1, 2, 2): the typed passphrase and every key appear nowhere. |
| HYG-04 | Reader after a wrong and then a right passphrase: 136 files and 2636228 bytes scanned (profile, HOME, TMPDIR, cwd) and 273 file-write events: 0 hits. The passphrase field is empty after both attempts. Decrypted values are visible on the page (6 hits in the harness stdout, the positive control). The storage, clipboard, download and network probe is empty; no crash dump or core file. |
| HYG-05 | No download or clipboard API call; nothing created in HOME outside the browser profile and Chromium's empty crash-reporter directory; cwd unchanged; no document-like file created outside the profile. |

Not scanned: process memory, swap, core dumps, page cache, terminal scrollback, shell history. Writes over 1 MiB would be
counted as truncated (none occurred). The reader legitimately shows decrypted values on screen.

## B3.4 Offline inspect, verify and prepare apart from network broadcast (P1)

Command: `node --test --test-concurrency=1 scripts/qualification/tor-recovery/offline-separation.test.mjs`. 3 tests, 3 pass.

OFF-01 executed steps S1 to S5, each in its own sandbox with the network denied and traced, 0 external socket attempts in each:
S1 inspect a header (130 ms), S2 decrypt and verify (538 ms), S3 derive the 4 one-time keys (796 ms), S4 open a journal in the
reader (2701 ms), S5 sign an unfunded synthetic transfer with a recovered key (802 ms; a 114-byte type 2 transaction whose
recovered signer equals the one-time address; the signing step does not echo the key). Steps S6 to S9 (scan for announcements,
read nonce and fees, broadcast, confirm) need a network, belong to no recovery tool, and were NOT executed. OFF-02: the script,
the reader source, its template and the built reader name no transaction, RPC or injected-wallet facility (with controls that
the pattern matches such code). OFF-03: the existing user guide already says to disconnect before supplying the passphrase and
that the script makes no network request.

UNVERIFIED: broadcast and every chain query. The signer in S5 is viem in the harness; no recovery tool in the repository signs
or broadcasts, so a recovered key today goes into a networked wallet. Offline sign-then-broadcast-later is an owner decision.

## B3.5 Safest reachability of guidance and native launch preparation (P1)

Command: `node --test --test-concurrency=1 scripts/qualification/tor-recovery/guidance.test.mjs
scripts/qualification/tor-recovery/native-kit.test.mjs`. 9 tests, 7 pass, 2 TODO.

| Test | Result |
|---|---|
| GUID-01 | The app shell's `<noscript>` block links `help.html` and `privacy.html`; both contain no script, no event-handler attribute and no off-origin load; `help.html` says "At Safest, use the static help." and "Keep the verified keystore file outside the browser." |
| GUID-02 (TODO, G3) | The static help does not name the offline recovery script. |
| GUID-03 | With JavaScript disabled in Chromium the reader renders its form, no status is ever written, no record appears and no message explains why. |
| GUID-04 (TODO, G4) | The reader has no `<noscript>` notice. |
| GUID-05 | The runbook has the required sections, says not to lower the security level or install an extension, states that at Safest JavaScript is disabled so the reader cannot run, names Node.js 22 and the script, carries the reader's SHA-256, and makes no completeness claim. |
| GUID-06 | Neither this file nor the runbook contains a fixture secret or a 32-byte `0x` value. |
| NK-01 | The native kit's manifest lists the reader and three synthetic journals with exact path, size and SHA-256; each matches its file; the reader hash equals the one every W3 suite used. |
| NK-02 | The loopback server is bound to `127.0.0.1` (checked on the socket), serves only `/reader.html` (byte-identical, `no-store`, `nosniff`), answers 404 for `/`, a journal path and three path-traversal forms, 421 for a non-loopback `Host`, 405 for POST. |
| NK-03 | Dry run in Chromium of the procedure's expectations: empty, older and newer journals open with the manifest's status, headings and record counts (0, 1 and 3 records); a wrong passphrase gives the expected refusal; 0 external socket attempts. |

Exact artifact for the native run: reader SHA-256 `a49b3400f376e854b0a6a77af7e380f95980a197dd2116c935a719cc93b201ae`, built by
`node tools/payment-journal-reader/build.mjs <out.html>`. The kit comes from
`node scripts/qualification/tor-recovery/native-kit.mjs <dir> --seed <seed>`, which writes `<dir>/kit/` with the files, their
hashes, the file and loopback launch methods, the control selectors and the expected observations. The procedure is in the
runbook under "Native Tor Browser procedure". Tor Browser was not started.

UNVERIFIED: the deployed site serving `help.html` at the same path; how Tor Browser at Safer and Safest renders the reader (from
`file://` and from loopback `http://`) and the static help; New Identity and restart in Tor Browser itself.

## What is and is not claimed

Claimed, within the labelled environments: from only a keystore or export file and its passphrase, the independent script
recovers keys offline in a fresh home, writes nothing, refuses damaged or hostile files with one fixed message and leaks none of
the canaries; from only a journal export and its passphrase, the reader shows exactly what the file holds offline in a fresh
profile, writes nothing, and leaks none of the canaries; neither tool needs a hosted site, a CDN, browser storage or the network.

Not claimed: anything about Tor Browser (all UNVERIFIED until the native run); that a recovery is complete (no format can show
it, and no tool says so); freshness of a journal export; broadcast or chain scanning; a second physical computer; scanning of
process memory, swap or core dumps; that the reader can run at Safest (the documentation says it cannot, and this was not
measured in Tor Browser).

## Evidence for the tests themselves

Negative results are only meaningful if the instrument can see a positive. Controls in the suite: IND-06 (a deliberate
connection attempt is seen and refused), HYG-00 (revealed keys and a planted file write are found), the SC-12k control run
(repository reads are seen), the reader-driver positive control (a misbehaving page trips the probe), a JavaScript-on control for
the scripting-off driver test, a mutation check in the fixtures test (removing the "omit one payment" step fails the test),
node-scan and static-scan unit tests that flag banned imports and external references, and OFF-02's pattern controls. The SC-10
flake was found by running the whole file four times, not by trusting one green run.

## Round 2 remediation (after the W5 review)

Reviewer: W5, `docs/qualification/tor/W5_REVIEW_FINDINGS.md` (rows F-W3-01, F-W3-02, F-W3-03 and the W3 re-run). This round
changes the offline reader (stacked patches that belong to the owner of #1004) and the harness. No `apps/web`, `packages`,
workflow, `scripts/qa/tor-privacy`, `scripts/pages` or `packages/external-pools` file changed, and no dependency.
None of it is Tor Browser evidence: Chromium 158 and Node 22 on Linux, network denied and traced as in Round 1.

### Commits and who must carry them

| Commit | Subject | Owner |
|---|---|---|
| `d1ec9b01` | fix(reader): accept a re-saved journal copy (byte-order mark, edge whitespace, upper-case hex) | #1004 owner: upstream this patch (`tools/payment-journal-reader/{normalize.ts,reader.ts,README.md}`) |
| `d5fbbafe` | fix(reader): tell a person with scripting off why the page does nothing and where to go | #1004 owner (`template.html`, `README.md`) |
| `11160ac6` | fix(reader): say above the records that an export shows only what it held when saved | #1004 owner (`reader.ts`, `README.md`) |
| `6abe2f7c`, `0b463bcf`, `50d313dd` | test(tor-recovery): guards for the three patches above | W3 |
| `fd384c75` | test(tor-recovery): open gaps name their owner, and a fixed gap can no longer stay a todo | W3 |
| `e74a9fa5` | test(tor-recovery): native kit launches the exact rebuilt reader and announces what it must show | W3 |

The three `fix(reader)` commits touch only `tools/payment-journal-reader/**`, so `git cherry-pick d1ec9b01 d5fbbafe 11160ac6` onto
#1004 carries them without any harness file. Their wording is the #1004 owner's to change; the harness pins it (`SCOPE_NOTE` in
`lib/journal-view.mjs`, the GUID-04 phrases) and the pins move with it.

### The new reader build (the exact artifact for the native run)

| Item | Value |
|---|---|
| Build command | `node tools/payment-journal-reader/build.mjs <new-output.html>` |
| Size | 431496 bytes (Round 1: 430228) |
| SHA-256 | `e6fcccd8571a11d5c4e70cd4c1a33cc62ac5f5a82d0be35d6ad48e6242b3e978` (Round 1: `a49b3400f376e854b0a6a77af7e380f95980a197dd2116c935a719cc93b201ae`) |
| Reproducible | yes: IND-02 byte-identical in both full runs below; two builds by hand gave one hash |
| Hash after each reader commit | `d1ec9b01` `2f73d04ee479f172cf53ca844f00d4af18caf5fc5132dd692fe1be69d52b651a`; `d5fbbafe` `0ea0c9f0e8acd5bd676ae7b0511e02ccaa9fce6ef899fa482d3649316f468f42`; `11160ac6` `e6fcccd8...` (final) |
| Kit | `node scripts/qualification/tor-recovery/native-kit.mjs <dir> --seed <seed>` wrote `reader.html` with that SHA-256 (checked with seed `round2-check`). The kit is built from the working tree, so the lead must run it from this branch's head; the manifest records `source.repositoryHead`. The runbook (`RECOVERY_QUALIFICATION.md`) carries the same hash and GUID-05 fails if it does not. |
| Kit additions | `journal-older-resaved.txt` (668 bytes: the older export with upper-case hex and a CRLF ending; must open exactly like `journal-older.txt`); `expected.scopeNote`; `expected.noScript` (heading and six phrases). NK-01 and NK-03 pin them. |

### F-W3-01 / D1: a re-saved journal copy is refused (medium)

Patch: `normalize.ts` removes one leading U+FEFF, trims ASCII whitespace (`\t \n \v \f \r` and space) at both ends and lower-cases only
`A-F` in the text after the last dot. `reader.ts` passes the result to `openJournalBackup`. The size precheck gains 1024 bytes
of slack so a re-saved maximum-size journal is not stopped before it is read. No crypto change.

Red first (before the patch), `node --test --test-concurrency=1 --test-name-pattern='SC-D1' scripts/qualification/tor-recovery/scenarios.journal.test.mjs`:
3 tests, 1 pass (SC-D1b, the negatives), 2 fail for the expected reason: SC-D1 "trailing LF: status" was the generic refusal and
SC-D1c's padded file was stopped by the size precheck. The unit test failed with `Cannot resolve entry module
tools/payment-journal-reader/normalize.ts` (feature missing).

Green (after), same command: 3 tests, 3 pass. SC-D1 is no longer a todo test: 7 re-saved variants open and show exactly the
authenticated plaintext (checked against the independent oracle, the same check every other scenario uses): trailing LF, trailing
CRLF, leading space, upper-case hex, UTF-8 BOM, tab/CR/LF padding on both ends, and BOM plus CRLF plus upper-case together.
SC-D1b, which pinned the old refusal, now pins what is not widened: 15 files refused with the one generic message and no record
shown (interior space, interior LF, interior tab, a non-hex letter in the body, quotes, `0x` before the body, truncated by one
character, by two, to the prefix, upper-case prefix, a no-break space before, an em space after, whitespace only, a tampered
upper-case copy, and a padded copy with the wrong passphrase). SC-D1c: padding up to 1024 bytes over the largest valid journal
reaches the journal check, 1025 bytes is stopped by the precheck.

Property tests, `node --test scripts/qualification/tor-recovery/lib/journal-normalize.test.mjs` (the real normaliser and the real
application library bundled for Node; seeded, replay with `W3_SEED=<seed>`): 8 tests, 8 pass. 2000 random paddings (with and
without a byte-order mark) each restored exactly; 2000 random case mixes of the hex tail restored exactly and the prefix never
case-folded; 4000 arbitrary strings idempotent (no byte-order mark) and never longer; 4000 arbitrary strings equal to an
independent reference of the only permitted edits; 1500 generated damaged files (inserted whitespace of every kind, non-hex,
odd truncation, cut prefix, junk before or after, damaged prefix) all refused with `Invalid journal backup` from the shape check,
before any key derivation (1500 refused, 0 benign, seed `54979e5e8c21`); a repaired copy opens to the identical plaintext and a
wrong passphrase, a flipped bit, an upper-case tampered copy and an even truncation are each refused by the cipher
(`OperationError`), not by the normaliser: integrity is still decided by the authenticated decryption.

Mutation checks of the normaliser (each against the 8 unit tests, then reverted): trim all Unicode whitespace (`\s`): 2 fail;
lower-case the whole text: 6 fail; no lower-casing: 3 fail; strip all interior whitespace: 2 fail; no byte-order-mark removal: 4
fail; strip every byte-order mark: 2 fail. Every mutation is caught.

Not the same as the app. The W2 restore preflight (`journalBackup/classify.ts` on `tor/w2-journal-backup`) trims with `String.trim`
(all Unicode whitespace, so a no-break space is accepted) and refuses upper-case hex (`/[^0-9a-f]/`). The reader's tolerance is
ASCII whitespace plus upper-case hex, as the review asked: a no-break space is refused by the reader and accepted by the app; an
upper-case copy is accepted by the reader and refused by the app. Neither direction affects safety; the owners can align them.
A browser's `Blob.text()` already removes one leading BOM, so a file with two BOMs opens (the browser removes one, the
normaliser the other); one BOM is the tested case. Whether Tor Browser's `Blob.text()` behaves the same is UNVERIFIED.

### F-W3-02 / G4: no `<noscript>` notice (medium, Safest users)

What the Node script recovers (checked before naming it): `scripts/recovery/stealth-export-recover.mjs` decodes the spec 18 stealth key
exports (public record, keypair file or files, master backup, raw private-key text) and the legacy seller keystore. It does not read
the payment-attempt journal, and no other file in the repository except the reader does (`grep` for `wallet-attempts` outside the
app, the reader and this harness finds only documents and end-to-end specs; the harness oracle is test-only and not shipped).
So for the journal the only offline route in the repository is the reader, which needs scripts; the notice says exactly that.

Notice text (rendered with scripting off, from the evidence record): "This page needs JavaScript. Scripts are turned off for this
page, for example by Tor Browser's Safest level, so it cannot open a journal and the form below does nothing. Do not lower Tor
Browser's security level or change its protections to make it run, and do not install an extension. To read this journal, open
this same page and your journal file in a different browser on this computer that does not block scripts, and switch the network
off before you type the passphrase. The Node recovery script scripts/recovery/stealth-export-recover.mjs opens GhostPay stealth key
exports and seller keystores only. It cannot open a payment journal, and no other tool in this repository does."

Red first: `node --test --test-concurrency=1 --test-name-pattern='GUID-0[34]' scripts/qualification/tor-recovery/guidance.test.mjs`: GUID-03
and GUID-04 failed ("the built reader carries the no-script notice"; "says that the page needs JavaScript"), GUID-04b (the control)
passed. Green: `node --test --test-concurrency=1 scripts/qualification/tor-recovery/guidance.test.mjs`: 8 tests, 7 pass, 1 todo
(GUID-02, below). GUID-04 is a normal test: the notice must say the page needs JavaScript, not to lower Tor Browser's security
level, not to install an extension, to use a different browser on the same computer with the network off, name the script by its
real path, say it opens key exports and seller keystores only and cannot open a payment journal; it must not ask for scripts to be
enabled or a protection disabled, must pass the no-completeness check, contain no URL, and the `<noscript>` block must hold no
link, script, style, image, form or event handler (exactly one `<noscript>` in the build). GUID-04b: with scripting on the page
shows none of that text. IND-01 to IND-06 pass on the new build (CSP unchanged in form: `default-src 'none'`, the one script and
the one style pinned by hash, 0 external references, 0 network APIs, 0 URL strings).
Mutation checks of the template, each against GUID-04 then reverted: ask to lower the level and enable JavaScript: fails; say the
script opens the journal: fails; add a link: fails.

UNVERIFIED: whether Tor Browser renders `<noscript>` for a `file://` or loopback page at Safer or Safest, and what its Safest level
does to this page at all (the runbook's statement comes from Tor's documentation). The native kit carries the expected notice.

### G1: the reader never says an export may be older (low)

Sentence added above the records of an opened journal (`#export-scope`): "This file shows what this export contained when it was saved;
it cannot show payments made after it, or whether any record is absent from it." Deviation from the suggested wording, on purpose:
the suggestion ended "or confirm nothing is missing", but the harness's no-completeness-claim check (`FORBIDDEN_CLAIMS`, used by SC-05
and others) matches "nothing is missing" even when it is negated, and I did not weaken that check. The sentence is identical for every
file, so it carries no freshness information (SC-06's forbidden-word check passes on it), and it is shown only after a successful open.

Red first: SC-05b failed ("the note appears exactly once above the records": 0 !== 1). Green:
`node --test --test-concurrency=1 scripts/qualification/tor-recovery/scenarios.journal.test.mjs`: 10 tests, 10 pass, 0 todo. SC-05b
(normal test): the sentence is the first text of the evidence area for an empty, an older and a newer export, appears once, is absent
before an open and after a wrong passphrase, passes `FORBIDDEN_CLAIMS` and the SC-06 freshness words, and is one sentence. SC-05 and
SC-06 are unchanged and pass.

### F-W3-03: todo tests must not hide regressions (low)

| Test | Round 1 | Round 2 | Why |
|---|---|---|---|
| SC-D1 | todo | normal test, passes | fixed (F-W3-01) |
| SC-05b | todo | normal test, passes | fixed (G1) |
| GUID-04 | todo | normal test, passes | fixed (F-W3-02) |
| SC-05k-G2 | todo | todo, renamed: "SC-05k-G2 gap (OPEN, todo): owner PR 931 (scripts/recovery/stealth-export-recover.mjs) must say that the all-discovered label is the exporter's statement; it is a todo here because this branch does not own that script" | the script belongs to #931; not edited here |
| GUID-02 | todo | todo, renamed: "GUID-02 gap G3 (OPEN, todo): owner of apps/web/help.html (W1, tor/w1-runtime-compat) must name or link the offline recovery route; it is a todo here because this branch does not own that file and the main-line help has no such text" | `apps/web/help.html` is not a W3 path |

New forcing function: `run.mjs` now reports a todo test that passes as `STALE TODO` and ends FAILED (exit 1), so a fixed gap cannot
stay marked as known. Checked end to end with `W3_HELP_HTML=<W1's help.html> node scripts/qualification/tor-recovery/run.mjs --only
guidance --out <dir>`: the run printed the stale-todo line for GUID-02 and `result: FAILED`; with the main-line help the same run ended
`result: OK` (8 tests, 7 pass, 1 todo). `lib/tap.mjs` parses it (unit test added in `lib/tap.test.mjs`).

GUID-02 oracle against W1's actual text. `git -C /home/user/ghostpay-wt/w1 show tor/w1-runtime-compat:apps/web/help.html` (branch head
`4d4449a63b8863844dd998dc047e622b3c206bd1`, file SHA-256 `2c67b297b9b40cf704f37c1610560dbe1540dcb7078459a5dd661f65432d3011`) says in
its "Recovery without the app" item that the saved keystore or export file and its passphrase are enough to recover keys on another
computer "with the Node.js recovery tools" and "Follow recover-stealth-payment-keys.md in the source repository", linking
`docs/user/recover-stealth-payment-keys.md`; that guide names `scripts/recovery/stealth-export-recover.mjs`, Node.js 22 or newer, the
two packages and the offline instruction (GUID-02b, a normal test). The Round 1 regex returned false on that text (W5 F-W1-05), and
it is not weakened for the main-line text: the new oracle (`lib/help-oracle.mjs`) accepts either a help text that names the script
(the old rule) or a link to that guide beside a Node.js mention in the same item whose target names the script and Node.js 22. It
rejects the main-line text, the word "recovery" alone, a link to another guide, a path in plain text, Node.js missing beside the link,
and a guide that no longer names the script (`lib/help-oracle.test.mjs`, 5 tests, 5 pass). Run on W1's `help.html` (`W3_HELP_HTML`),
GUID-02 passes (`ok ... # TODO`); on the main-line help it fails as a TODO. So G3 is closed once W1 merges, and the runner then
demands that the `todo` option be removed. This does not cover what the page says at Tor Browser Safest, which stays UNVERIFIED.

### Re-run of the whole runner, twice (flake check)

Command (each run from a new empty output directory, one heavy suite at a time):

```sh
GHOSTPAY_CHROMIUM=/opt/pw-browsers/chromium PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
  node scripts/qualification/tor-recovery/run.mjs --out <dir>
```

Code under test: `e74a9fa5` (the later commits only add a test diagnostic and these documents). Chromium 158.0.8127.88, Node v22.23.5,
strace 6.8.

| Suite | Round 1 (tests, pass, todo) | Run 1 | Run 2 |
|---|---|---|---|
| lib | 72, 72, 0 | 86, 86, 0 (53.5 s) | 86, 86, 0 (55.1 s) |
| scenarios.journal | 9, 7, 2 | 10, 10, 0 (38.6 s) | 10, 10, 0 (34.5 s) |
| scenarios.journal.faults | 6, 6, 0 | 6, 6, 0 (38.0 s) | 6, 6, 0 (37.0 s) |
| scenarios.keys | 13, 12, 1 | 13, 12, 1 (51.2 s) | 13, 12, 1 (45.3 s) |
| independence | 6, 6, 0 | 6, 6, 0 | 6, 6, 0 |
| secret-hygiene | 6, 6, 0 | 6, 6, 0 | 6, 6, 0 |
| offline-separation | 3, 3, 0 | 3, 3, 0 | 3, 3, 0 |
| native-kit | 3, 3, 0 | 3, 3, 0 | 3, 3, 0 |
| guidance | 6, 4, 2 | 8, 7, 1 | 8, 7, 1 |
| **Total** | **124, 119, 5 todo** | **141, 139, 0 fail, 2 todo, 0 skipped** | **141, 139, 0 fail, 2 todo, 0 skipped** |
| Fixture canaries checked, hits in outputs | 20, 0 | 20, 0 | 20, 0 |
| Evidence records | 44 | 49 | 49 |
| Stale todos | n/a | 0 | 0 |
| Wall time | n/a | 3 min 50 s | 3 min 36 s |
| Fixture seed | `9fafb7891751` | `8f2ecfe38e96` | `85ff8cd79433` |

Both runs ended `result: OK`, exit 0. No flake: identical counts in the two runs, 0 failures, 0 skipped, 0 cancelled, the same reader
hash and size in both, 0 external socket attempts in every traced run. The two remaining todo tests are SC-05k-G2 and GUID-02. New
tests: lib +14 (8 normaliser properties, 5 help-oracle, 1 stale-todo), SC-D1c, GUID-02b, GUID-04b; SC-D1b, SC-05b and GUID-04 changed
meaning as described. Trace counts differ between runs, as W5 noted: IND-03 traced 12016 lines in run 1 and 12223 in run 2 (0 external
attempts, 11 local socket calls, 0 inet sockets in both); SC-12a counted 1605 and 1604 browser file accesses. Counts of traced
lines are measurements of one run, not constants; the conclusions are.

### Other verification

| Command | Result |
|---|---|
| `node --test --test-concurrency=1 tools/payment-journal-reader/test.mjs scripts/recovery/stealth-export-recover.test.mjs scripts/recovery/seller-keystore-recover.test.mjs scripts/recovery/seller-keystore-recover.fuzz.test.mjs` | 47 tests, 47 pass, 0 fail (same as Round 1; the reader's own browser test passes with the patches) |
| `npx --no-install tsc -p tools/payment-journal-reader/tsconfig.json` | exit 0 |
| `npx --no-install eslint tools/payment-journal-reader/reader.ts tools/payment-journal-reader/normalize.ts` | exit 0, no output |
| `eslint` on `scripts/qualification/tor-recovery/**` | not applicable: the repository config ignores that path ("File ignored because of a matching ignore pattern") |
| `node scripts/agent/affected.mjs --base 5895750` | 0 affected workspaces; only `scripts/qualification/**`, `tools/payment-journal-reader/**` and docs changed |
| `npm test -w apps/web`, coverage | NOT RUN, not needed: no `apps/web` file changed (`git diff 5895750..HEAD --name-only` lists no `apps/web`, `packages` or workflow path); coverage thresholds untouched |
| `bash scripts/scan-secrets.sh` | "OK: no committed env files or key material found." |
| `git diff 5895750..HEAD -- package.json package-lock.json apps/*/package.json packages/*/package.json` | empty (0 bytes): no dependency change |

### UNVERIFIED after Round 2

- Everything in Tor Browser: the kit has not been launched. Whether the reader's `<noscript>` notice appears at Safer or Safest from `file://`
  or loopback `http://`; whether `Blob.text()` there removes a BOM as Chromium's does; New Identity and restart in Tor Browser itself.
- The three `fix(reader)` patches have not been reviewed or built by the #1004 owner; the harness pins their wording.
- The `<noscript>` sentence "for example by Tor Browser's Safest level" rests on Tor's own documentation of that level, not on a measurement.
- Behaviour of the app's restore preflight (W2) against the reader's tolerance beyond the differences listed under D1.
- G2 (script output says nothing about the exporter's `all-discovered` label) and G3 (static help) are not fixed on this branch.
