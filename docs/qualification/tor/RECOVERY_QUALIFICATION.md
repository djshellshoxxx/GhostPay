# Independent offline recovery: Tor Browser qualification (W3)

Status: experimental, testnet and synthetic fixtures only. Base: PR #1004 head `5895750ddc2bb561e2fc284cd942875dd07e106f`.
Nothing in this document was run inside Tor Browser. Every result below says what kind of run produced it:

| Label | Meaning |
|---|---|
| Node/Linux | Node 22 process on Linux, network denied with `unshare -rn`, calls traced with `strace -f`. Not Tor Browser evidence. |
| Chromium/Linux | Playwright Chromium 158, `file://`, same isolation. Not Tor Browser evidence. |
| Static | Source or built-artifact analysis. Not Tor Browser evidence. |
| UNVERIFIED | Needs the native Tor Browser run described under [Native Tor Browser procedure](#native-tor-browser-procedure). |

Exact commands, counts and results are in [W3_EVIDENCE.md](W3_EVIDENCE.md). The test harness is
`scripts/qualification/tor-recovery/` (`node scripts/qualification/tor-recovery/run.mjs` runs everything).

## Runbook for a Tor Browser user

This runbook does not ask you to weaken Tor Browser. Do not lower your Tor Browser security level, do not install an
extension or add-on, and do not turn off NoScript or any other protection to recover something. Every route below works
with the protections you already have, by moving the offline work out of Tor Browser, never by changing Tor Browser.

What you need depends on the file you kept:

| You kept | Offline tool | Needs scripting in a browser? |
|---|---|---|
| `ghostpay-keystore.json` (seller keystore) and its passphrase | Recovery script `scripts/recovery/stealth-export-recover.mjs` (Node.js 22 and two packages) | No |
| `ghostpay-stealth-keypair(s).json`, `ghostpay-stealth-master.json` and the passphrase | Same script | No |
| An encrypted payment-attempt journal (`GhostPay.wallet-attempts.v1...` text) and its passphrase | Offline journal reader, a single HTML file (`tools/payment-journal-reader`) | Yes |

Prepare while you are online and before you need it, on a computer you trust:

1. Keep the keystore or export file and its passphrase in separate places (the existing guide,
   [Recover stealth payment keys without GhostPay](../../user/recover-stealth-payment-keys.md), says the same).
2. Build or copy a recovery kit: `stealth-export-recover.mjs` plus `node_modules/@noble/curves` and
   `node_modules/@noble/hashes` (both 2.4.0 at this base). Node.js 22 or newer must be installed on the machine you will
   recover on. The kit was run from a folder holding only these files with Node's permission model limiting reads to
   that folder (SC-12k).
3. Keep a copy of the built reader HTML if you keep journal exports. Its SHA-256 at this base is
   `e6fcccd8571a11d5c4e70cd4c1a33cc62ac5f5a82d0be35d6ad48e6242b3e978` (the build is byte-reproducible, IND-02). Compare it
   with the hash published by whoever built it for you before you trust a copy.

To recover keys (all offline; disconnect the network before you type the passphrase):

```sh
node stealth-export-recover.mjs ghostpay-keystore.json --inspect
node stealth-export-recover.mjs ghostpay-keystore.json --expected-meta-address st:eth:0x<your meta-address>
node stealth-export-recover.mjs ghostpay-keystore.json --scan-announcement @announcement.json --reveal-private-keys
```

The script asks for the passphrase without echo, or reads it from standard input. It never accepts it as an argument or
from the environment (SC-07c). It prints a revealed payment key to standard output only; do not redirect it to a file
(HYG-02). `--inspect` shows the file's own claim about who it belongs to and says that the claim is not authenticated
until the file is decrypted (SC-09k).

To read a journal: open the reader HTML from disk, choose the journal file, type the passphrase. The reader makes no
network request, writes nothing to browser storage and creates no file (IND-03, HYG-04, HYG-05, Chromium/Linux).
It shows what the file holds. It does not restore protection against duplicate payments in the payment app, and it
cannot say whether the file is the latest one (see [What the formats can and cannot prove](#what-the-formats-can-and-cannot-prove)).

To move funds you need the network: finding announcements of payments that are in no export, reading the nonce and
fees, broadcasting and confirming. No recovery tool in this repository does any of that
(see [Offline steps and network steps](#offline-steps-and-network-steps)). Use the Tor-capable route you already
trust for broadcasting, after you have prepared the transfer offline.

### At Safest

Tor documents Safest as "JavaScript is disabled by default on all sites" and Safer as "JavaScript is disabled on all
non-HTTPS sites" (support.torproject.org, security levels, read 2026-12-16). Consequences, each stated at the strength the
evidence supports:

- At Safest, JavaScript is disabled, so the journal reader, which is a script, cannot run in Tor Browser at that level.
  This follows from the documentation. In Chromium with scripting off the reader shows a notice that it needs
  JavaScript, that Tor Browser's security level and protections are not to be lowered, that the journal can be read in a
  different browser on the same computer with the network off, and that the Node script opens key exports and seller
  keystores only and cannot open a journal (GUID-03, GUID-04). UNVERIFIED in Tor Browser itself, including whether
  Tor Browser renders `<noscript>` content for a page opened from `file://`.
- Whether Safer runs a reader opened from `file://` or from a loopback `http://` address is UNVERIFIED. The native
  procedure measures it.
- The key-recovery script is not a browser page, so the security level does not affect it.
- The GhostPay web app also needs scripting. With scripting off it shows a static page that links to `help.html` and
  `privacy.html`, which contain no script, and `help.html` already says "At Safest, use the static help" and to keep
  the keystore file outside the browser (GUID-01, Static). The static help does not yet name the offline recovery
  script (gap G3); W1's help text links the guide that does (see G3 below).

What to do at Safest, without changing Tor Browser:

1. Leave Tor Browser as it is. Do not lower the security level to read a file.
2. For keys, run the recovery script with Node.js on an offline computer (or any computer with the network switched off).
3. For a journal, open the reader HTML in a different browser on an offline computer. The reader needs no network and
   sends nothing (IND-03). Treat the screen contents as sensitive.
4. Do any online step (scan, nonce, broadcast) in Tor Browser at the level you normally use, with the prepared data.

## Scenario results

All rows are Node/Linux or Chromium/Linux runs on synthetic fixtures, with the network denied and traced. "Events" such as
New Identity are emulated by removing the same browser state; they are not Tor Browser events. Defects and gaps are
listed after the table.

### Payment-attempt journal (offline reader, Chromium/Linux)

| ID | Situation | What was asserted | Result |
|---|---|---|---|
| SC-01 | Complete browser storage loss | Profile deleted; the file and passphrase reopen the identical evidence | Verified |
| SC-02 | Browser restart | Same profile, new process; same | Verified |
| SC-03 | New Identity (emulated) | Profile state removed, new window; same | Verified emulation; the real event UNVERIFIED |
| SC-04 | New installation | New profile and home, reader copied to another path; same | Verified |
| SC-05 | Missing wallet records | Empty, older and newer exports show exactly their plaintext; unresolved attempts show "unknown", never "failed"; no completeness, freshness or safety wording; the opened view starts with one fixed sentence saying it shows only what the export held when saved (SC-05b) | Verified |
| SC-06 | Outdated export | An older authentic export opens with the same status line as the newest | Verified; shows the format cannot detect staleness |
| SC-07 | Wrong passphrase, corrupt or foreign file | 12 failure classes give one generic refusal; empty or oversize file gets a precheck message; cost bounded to one scrypt (N=2^17) per attempt | Verified |
| SC-08 | Bit flips, truncation, splices | Seeded mutations (flip, truncate, append, prefix change, insert, drop): the application journal library, which is the code the reader bundles, and an independent `node:crypto` decoder agree, refuse every changed file and accept only the identical one. Driven in Node, not through the page | Verified (randomised, seed recorded) |
| SC-09 | "Authenticated inventory" | The plaintext is two lists with a closed set of record fields; there is no count, revision, timestamp or manifest | Premise does not exist; tested what does |
| SC-10 | Interrupted mid-open | Browser killed during decryption: no secret or record in any file; rerun works | Verified |
| SC-11 | Duplicate attempts | Repeated and alternating opens are idempotent; a later open replaces, never merges | Verified |
| SC-12 | Separate computer (emulated) | Copied files only; the browser opened nothing under the repository, the main checkout or the invoking user's config | Verified emulation; a second physical computer UNVERIFIED |

### Keys (recovery script, Node/Linux)

| ID | Situation | What was asserted | Result |
|---|---|---|---|
| SC-01k to SC-04k | Storage loss, restart, New Identity, new install | The keystore alone recovers all four vector payment keys, offline, in a fresh HOME, writing nothing, with zero non-local socket attempts | Verified |
| SC-05k, SC-06k | Missing or outdated records | Selected (3 of 4), single (1 of 4) and an understated "all-discovered" (1 of 4) exports decode cleanly and cannot reveal what they omit; the master key plus announcements recover all four | Verified |
| SC-07k, SC-07b | Wrong passphrase, tampering, hostile cost parameters | One fixed refusal, empty stdout; hostile `N`, `r`, `p` refused before any key derivation, in under 2.5 s and under 200 MB | Verified |
| SC-07c | Passphrase channel | Argv passphrase is a usage error (exit 2) and not echoed; environment variables ignored | Verified |
| SC-08k | Corrupt backup | Every single-character change and every truncation of a real keystore (2006 cases) refused; none decoded to other keys | Verified |
| SC-09k | Inventory | The keystore holds three keys and nothing else; `--inspect` says the identity is not authenticated until decryption | Verified |
| SC-10k | Interrupted | Ten kills at 0 to 900 ms (SIGKILL and SIGTERM): stdout empty or the complete result, no file created, rerun byte-identical | Verified |
| SC-11k | Duplicate attempts | Three sequential and three concurrent runs byte-identical; input file unchanged | Verified |
| SC-12k | Separate computer (emulated) | Kit folder only, Node permission model; no read under the repository or the user profile; control run proves the check can see such reads | Verified emulation |

### Independence, hygiene, separation, guidance

| ID | Claim | Kind | Result |
|---|---|---|---|
| IND-01 | Built reader has no external reference, no network API, no URL string; CSP pins the one script and style by hash | Static | Verified |
| IND-02 | Reader build is byte-reproducible | Static | Verified |
| IND-03 | Reader opens a journal from a lone `file://` page with zero non-local socket attempts, only `file://` requests and no storage API use | Chromium/Linux | Verified |
| IND-04 | Script and the carried packages name no network, process or worker module | Static | Verified |
| IND-05 | Script run with zero socket calls of any kind | Node/Linux | Verified |
| IND-06 | Control: the same sandbox and trace do see a deliberate connection attempt | Node/Linux | Verified |
| HYG-00 to HYG-05 | No passphrase, master key, payment key or decrypted record value in stdout, stderr, files written, directories or the browser profile; revealed payment keys only on stdout; no download, clipboard or crash dump | Node/Linux, Chromium/Linux | Verified within the scan limits below |
| OFF-01 | Inspect, verify, derive, open a journal and sign a transfer offline | Node/Linux, Chromium/Linux | Verified; broadcast not performed |
| OFF-02 | No recovery tool names a signing, RPC or broadcast facility | Static | Verified |
| NK-01 to NK-03 | Native kit hashes, loopback server, dry run in Chromium | Static, Chromium/Linux | Verified |
| GUID-01 to GUID-06 | Static help reachable without scripts; runbook content; no fixture secret in these documents | Static, Chromium/Linux | Verified (GUID-02 is an open gap, below) |

Scan limits for HYG: process memory, swap, core dumps, the page cache, terminal scrollback and shell history were not
scanned; writes larger than strace's 1 MiB capture would be counted and reported (none occurred).

### Defects and gaps found

| ID | Finding | Severity | Owner | Status |
|---|---|---|---|---|
| D1 | The reader refused a saved journal with a trailing LF or CRLF, a leading space, or upper-case hex, using the same generic refusal as a wrong passphrase. A person who re-saves the file in an editor could be told their backup is bad. **Fixed in Round 2** by a stacked patch to the reader (`tools/payment-journal-reader/normalize.ts`): one leading byte-order mark is removed, ASCII whitespace at both ends is trimmed and the hex after the last dot is lower-cased; interior whitespace, non-hex, truncation, a changed prefix and non-ASCII whitespace are still refused and the authenticated decryption still decides integrity. SC-D1 is now a normal test; SC-D1b and SC-D1c pin what is not widened. | Medium: recovery availability, not confidentiality | #1004 (patch commit labelled `fix(reader)`, to be upstreamed by its owner) | Fixed in this branch; owner of #1004 must carry the patch |
| G1 | The reader page never said an export may be older or incomplete, or that an empty export proves nothing. Its README did. **Fixed in Round 2** by a stacked patch: the opened view starts with one fixed sentence, "This file shows what this export contained when it was saved; it cannot show payments made after it, or whether any record is absent from it." It limits the claim and carries no per-file information (SC-05b is now a normal test). It does not say the file is complete, current or safe. The wording differs from the first suggestion ("or confirm nothing is missing") because the harness's no-completeness-claim check rejects that phrase even when it is negated. | Low: overclaim risk | #1004 (patch commit labelled `fix(reader)`, to be upstreamed by its owner) | Fixed in this branch; owner of #1004 must carry the patch |
| G2 | The script prints the exporter's `all-discovered` scope without saying it is the exporter's statement and not an inventory (SC-05k shows an understated file is accepted). TODO test SC-05k-G2 (its name says it is open and which PR owns it). | Low | #931 (`scripts/recovery/stealth-export-recover.mjs`; not editable from this branch) | Open; proposal below |
| G3 | The static help reachable at Safest does not name the offline recovery script. TODO test GUID-02 (its name says it is open and which branch owns it). W1's branch (`tor/w1-runtime-compat`, `apps/web/help.html`) adds a sentence that links `docs/user/recover-stealth-payment-keys.md` beside a mention of the Node.js recovery tools, and that guide names `scripts/recovery/stealth-export-recover.mjs`, Node.js 22 and both packages (GUID-02b). The oracle (`lib/help-oracle.mjs`) accepts that form as well as a help text that names the script itself, and still rejects the main-line text; run against W1's actual `help.html` it passes. So the gap is closed once W1 merges, and the runner then reports a STALE TODO until `todo` is removed from GUID-02. | Low to medium: Safest users are told "use the static help" but find no route | `apps/web/help.html` owner (W1) | Open on this branch; closed by W1's text once merged |
| G4 | The reader had no `<noscript>` notice, so with scripting off the form rendered and silently did nothing. **Fixed in Round 2** by a stacked patch to the reader template: the notice says the page needs JavaScript, not to lower Tor Browser's security level or install an extension, to use a different browser on the same computer with the network off, and that the Node script opens key exports and seller keystores only and cannot open a journal. GUID-04 is now a normal test (GUID-04b: the notice is not shown with scripting on). | Medium for Safest users | #1004 (patch commit labelled `fix(reader)`, to be upstreamed by its owner) | Fixed in this branch; owner of #1004 must carry the patch |

## What the formats can and cannot prove

| Format | What the cryptography proves | What it cannot prove |
|---|---|---|
| Journal v1 (`attemptJournalPortable.ts`) | Whoever produced the file knew the passphrase and the whole plaintext is unchanged (AES-256-GCM over the whole blob, scrypt N=2^17) | That the file is the latest, that it lists every attempt, or that nothing was rolled back. There is no count, revision, timestamp or manifest, so an older authentic file is indistinguishable from a newer one (SC-06, SC-09). An absent record cannot show that a payment was not made. |
| Seller keystore v1 | The three keys decrypt, are in range, are distinct and match the meta-address and signer written in the file | Anything about payments |
| Spec 18 keypair export | Each key controls its listed address; the header (chain, count, scope, addresses) is authenticated against change | That `scope: all-discovered` is true. The label is chosen by the exporter; a file holding 1 of 4 payments with that label is accepted (SC-05k). |
| Spec 18 master export | The master pair can recompute the one-time key of any scheme-1 payment, given its announcement | Which payments exist. Finding announcements needs chain data, so completeness is only reachable with a network. |

So: the tools report what a file contains and whether it is intact. None of them reports, and none should be read as
reporting, that recovery is complete.

Duplicate-payment protection: native Tor Browser 16.0.4 testing in #986 found the payer journal empty after a same-profile
restart. The reader displays evidence from a file; opening a file there does not put it back into the payment app and
does not restore the guard. That limit is the reader's README's own statement, and it was not re-measured by W3.

## Offline steps and network steps

| Step | What | Tool | Needs network |
|---|---|---|---|
| S1 | Inspect a keystore or export header | script `--inspect` | No (executed offline, OFF-01) |
| S2 | Decrypt and verify a keystore or export | script | No (executed) |
| S3 | Derive a one-time key from a supplied announcement | script `--scan-announcement` | No (executed) |
| S4 | Open a journal | offline reader | No (executed) |
| S5 | Build and sign a transfer from a recovered key | no recovery tool does this; the harness used viem to show it needs no network | No (executed with the harness signer; signer recovered from the bytes equals the one-time address) |
| S6 | Find announcements of payments in no export | GhostPay Scan or a block explorer | Yes, not executed |
| S7 | Read nonce, fees, balance | RPC provider or wallet | Yes, not executed |
| S8 | Broadcast | RPC provider or wallet | Yes, not executed; UNVERIFIED |
| S9 | Confirm inclusion and finality | RPC provider or explorer | Yes, not executed |

No offline sweep tool exists in this base. A person who recovers a key today imports it into a wallet (guide, Option C),
which normally contacts an RPC provider on its own. Preparing a signed transfer offline and broadcasting it later through a
Tor-capable path would remove the exposure of the key to a networked wallet; it is not provided and is listed as an owner
decision.

## Native Tor Browser procedure

W3 did not start Tor Browser. The lead can run the following with the native harness in `/home/user/tor-native`.

1. Build the kit (synthetic data, a fresh seed each time unless `--seed` is given):

   ```sh
   node scripts/qualification/tor-recovery/native-kit.mjs /tmp/w3-native --seed <seed>
   ```

   It writes `/tmp/w3-native/kit/` with `reader.html`, `journal-empty.txt`, `journal-older.txt`, `journal-newer.txt`,
   `journal-older-resaved.txt` (the older export as an editor leaves it: upper-case hex and a CRLF ending; it must open
   exactly like `journal-older.txt`) and `manifest.json` (exact paths, byte sizes, SHA-256 of each, the synthetic
   passphrase, the control selectors and the status, scope note, heading and record counts a correct run must show, and the
   no-script notice a run without scripts must show). The reader's SHA-256 must equal
   `e6fcccd8571a11d5c4e70cd4c1a33cc62ac5f5a82d0be35d6ad48e6242b3e978` at this base; if it differs, the base changed and
   this document is stale.
2. Launch methods to compare, per security level (Standard, Safer, Safest):
   - `file`: the manifest's `launchMethods[0].url`, a `file://` URL of the kit's `reader.html`. No server.
   - `loopback-http`: `node scripts/qualification/tor-recovery/serve-loopback.mjs /tmp/w3-native/kit/reader.html` prints
     `http://127.0.0.1:<port>/reader.html`. It binds loopback only and serves that one file.
   - Hosted `https` is deliberately not provided: it would add a hosted-site dependency to a recovery path.
3. For each level and method, record: did the page script run (does the status line change after submit); if it did not,
   whether the no-script notice in `expected.noScript` is shown; the status line text; the scope note at the top of the
   evidence area (`expected.scopeNote`); the headings and number of record cards for each of the four journals and for a wrong
   passphrase; whether any
   request left the browser (the harness's SOCKS observer); whether any storage was written. The control selectors
   (`#journal-file`, `#passphrase`, `#open-journal`, `#clear-journal`, `#status`) are in the manifest. The harness'
   WebDriver file upload (`attach` onto the file input) needs the preference `dom.file.createInChild` the harness already
   sets.
4. Compare with `expected` in the manifest. Hypotheses to confirm or refute, not results: Standard runs the reader from
   both methods; Safest does not run it from either; Safer may or may not for `file://` and loopback `http://`.
5. Same-profile restart and New Identity: open a journal, restart or press New Identity, reopen the reader. Expected from
   the Chromium/Linux emulations (SC-02, SC-03): the reader shows nothing until a file is chosen again, then the same evidence.
6. At Safest also load the app's `help.html` and record whether it renders and whether any recovery route is named (G3).
7. Record as UNVERIFIED anything not run, and keep Chromium results labelled as Chromium.

The dry run of this procedure in Chromium (NK-03) shows the kit's expected values are correct for the reader; it says
nothing about Tor Browser.

## Limitations and UNVERIFIED

- Tor Browser itself: nothing was run in it. New Identity and Tor Browser restart are emulated by removing Chromium profile
  state. Safer and Safest behaviour for the reader is derived from Tor's documentation only.
- `file://` in Chromium is a secure context with `crypto.subtle`; that Tor Browser treats `file://` or loopback `http://`
  the same way is UNVERIFIED.
- "Separate computer" is the same machine and kernel with a fresh home and an empty working folder.
- Broadcast, chain scanning and finality were not exercised; the offline signer is a harness helper and its transaction
  was never sent anywhere.
- The recovery script needs Node.js 22 and two packages; it is not a single dependency-free file and not a browser tool.
  A person who has lost everything and has neither must obtain them first.
- Timing: a file that is not shaped like a journal is refused several times faster than one that reaches the key
  derivation (medians 81 ms against 553 ms in the recorded run, SC-07). That reveals only that the file looks like a journal. It is not a passphrase oracle. There is no rate
  limit, because the tools are offline; the only brake is one scrypt (N=2^17, r=8, p=1) per attempt.
- The reader bundle is about 430 KB and contains 656 modules including the whole application locale and unreachable
  `localStorage` and `sessionStorage` accessor code. The runtime probe records no storage, network, clipboard or download
  API access. This is attack surface that a slimmer build would not carry.
- `lib/journal-oracle.mjs` is a test-only reimplementation of the journal container used for differential checks. It is not a
  reader and nothing ships it; the lead may remove it, at the cost of the SC-07 and SC-08 differential checks.
- The payment CLI commands marked offline in `packages/cli` (`payment inspect`, `invoice verify`, `scan plan`) were not
  exercised: they are not part of key or journal recovery.
- Not scanned for secrets: process memory, swap, core dumps, page cache, terminal history.

## Owner decisions

Proposals, none implemented here (the paths are not W3's).

1. #1004 (journal reader): carry the three stacked patches made in Round 2, each a separate `fix(reader)` commit that touches only
   `tools/payment-journal-reader/**`: accept a re-saved copy (D1, `normalize.ts`), a `<noscript>` notice (G4) and the
   export-scope sentence (G1). Their wording is the owner's to change; the harness pins it (`SCOPE_NOTE`, GUID-04) and the
   pins move with it. Not done and still proposed: a slimmer standalone build. W2's proposed v2 manifest (a counter and
   creation time inside the authenticated plaintext) is the only way to make staleness detectable; it changes the format and
   is not part of this work. The app's own restore preflight (`journalBackup/classify.ts`, W2) trims with `String.trim`
   (Unicode whitespace) and refuses upper-case hex, so it is not identical to the reader's tolerance (ASCII whitespace,
   upper-case hex accepted); the difference is harmless for recovery but is the owners' to align.
2. #931 (script): print that `scope` is the exporter's statement and not an inventory (G2). Consider publishing a prebuilt
   single-file or folder kit so that recovery needs Node.js and nothing else.
3. `apps/web/help.html` (W1): add a pointer from the static help to the offline recovery route (G3). W1's sentence, which links
   the guide that names Node.js 22, the script and both packages, closes the gap when it merges; GUID-02 then reports a
   STALE TODO until its `todo` option is removed.
4. #916 and #964 (harness and workflow, not edited here): run `scripts/qualification/tor-recovery/run.mjs` in CI where
   `unshare -rn` and `strace` are available; add the kit and the three launch cases above to the native Tor Browser run; add
   a restart check that opens a journal export before and after a same-profile restart.
5. Whether to provide an offline sign-then-broadcast-later path for a recovered one-time key. It would be new
   functionality; it is listed because it is the only way to avoid putting a recovered key into a networked wallet.
6. Whether to keep `lib/journal-oracle.mjs` (see Limitations).
