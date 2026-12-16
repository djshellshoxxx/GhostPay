# W4 evidence: Tor network reliability and UX

Worker W4, 2026-12-16. Branch `tor/w4-network-ux`, base `main` `d428dffc57472149bf64bfced016965a972e3b7a`.
Companion file: `NETWORK_RELIABILITY.md` (policy, measurements, owner decisions).

## Classification

**Nothing in this file is native Tor Browser evidence.** W4 did not start Tor Browser and did not touch the live Tor
network. Every result comes from Node, jsdom or a loopback server driven by `packages/net-harness` and scripted fakes.
They prove how GhostPay's own code behaves when the network fails the way a slow circuit does. They do not prove what Tor
Browser or Tor does. Measurements of time and size are from one Node 22 machine (Xeon 2.1 GHz) and are not Tor numbers.

## Acceptance criteria

| Id | Criterion | Result | Evidence |
|---|---|---|---|
| B4.1 | RPC under Tor-like conditions (delay, hang, drop, 429); `AbortSignal` cancel; bounded jittered backoff; `Retry-After` honoured; no retry of `eth_sendRawTransaction`; request amplification measured and reduced | **Done** | `packages/chain-adapters/src/rpc.ts`, `errors.ts`. 55 new tests: `rpc.resilience.test.ts` (39, fakes plus fast-check properties), `rpc.torlike.test.ts` (16, real `fetchTransport` against loopback `startHttpEcho` and a scripted server, `rpc.harness.testutil.ts`). Amplification table in `NETWORK_RELIABILITY.md`: submission after deadline 5 requests and 3 sends became 1; dropped then alive 2 sends became 1; 429 with `Retry-After: 3600` 4 requests became 1; `Retry-After: 2` honoured (waits 2000 ms, was 100 to 200 ms). Reads under a hard outage still cost 4 requests (not reduced; listed as a proposal). |
| B4.2 | Duplicate-submission prevention under interruption against the existing journal and guard; document seam gaps | **Done, one gap characterised and documented, not closed** | `apps/web/src/lib/torNetwork/interruptedSubmission.test.ts` (10) and `interruptedSweep.test.ts` (7). Five fault kinds each give one wallet request (payer) or one raw send (sweep), a kept hash, a refused repeat after a reload, and an unknown outcome carrying `expectedHash`. The storage-wiped-profile gap has a test named `KNOWN GAP` (two wallet sends). The journal files and `Pay.tsx`/`wallet.ts` logic were not edited. |
| B4.3 | Failure copy: pending, completed, failed, unknown; rate limit and DNS/connection; slow-operation progress; nothing sensitive; `wss://` accepted but unusable; plaintext RPC URL disclosure | **Done** | `apps/web/src/lib/torNetwork/networkFailure.ts` (29 tests incl. a 200-run fast-check property that no URL, key or code is ever rendered), `components/SlowHint.tsx` (5), Settings changes (14 in `Settings.torNetwork.test.tsx`), one clause in `payExec.ts` `postBroadcastDetail`, `captureUserMessage`. Strings under `torNetwork.*` in en, es, ja and ar; all classified in `securityKeys.ts`. Pending, completed, failed and unknown already existed as `transaction.phase.*`; W4 added the reason a check failed. |
| B4.4 | No injected wallet: clear explanation and only alternatives that exist in shipped code; no WalletConnect | **Done** | `components/NoWalletNotice.tsx` (4 tests) mounted in `Pay.tsx`; `Pay.test.tsx` no-wallet test extended (no connect button, no Prepare, no payment-request image, wallet heading kept). Checked in source: the EVM payer view imports only `PaymentProofQr`; `PlainPaymentRequest` is used only by Solana and Tron views; WalletConnect is not shipped. So the text names no alternative. |
| B4.5 | Bundle performance: measure; scrypt N=2^17; propose; implement only low-risk | **Measured; one low-risk fix done; the rest are proposals** | Lean Pages build measured (entry 1,540,720 B raw, 461,306 B gzip -9, 366,005 B brotli q11). scrypt measured in Node (median 704 ms async, 685 ms sync; V8 `--jitless` proxy 37.7 s at 2^17). Done: `computeReleaseHashOnce` in `release.ts`, used by `Home.tsx` (`release.test.ts` +7, `Home.release.test.tsx` 2). Safer and Safest timings are UNVERIFIED. |
| Docs | `W4_EVIDENCE.md`, `NETWORK_RELIABILITY.md` | Done | This file and `NETWORK_RELIABILITY.md`. |

## Commands run

All from `/home/user/ghostpay-wt/w4`, final code state unless a row says otherwise. Code did not change after the commit
`460cb79`; the two files in `docs/qualification/tor/` are the only later change.

| Command | Result |
|---|---|
| `npm ci --ignore-scripts`, then `npm run build:libs` (start of session, logged to `/tmp/W4-setup.log`) | Exit 0 each. |
| `npm run build -w packages/chain-adapters` (so `apps/web` sees the final `rpc.ts`) | Exit 0. |
| `npm run typecheck`, `npm run lint`, `npm test` in `packages/chain-adapters` | Exit 0 each. 30 files passed; 628 tests passed, 22 skipped (650). Coverage 97.42 / 96.39 / 99.12 / 99.06 (thresholds 95 / 90 / 95 / 95). `rpc.ts` 98.65 / 97.37 / 96.29 / 100. Baseline: 28 files, 573 passed, 22 skipped, coverage 97.36 / 96.51 / 99.03 / 98.94. |
| `npm test -w apps/web` (coverage run, then the no-coverage config run), once, after the last code commit | Exit 0, 14 min 3 s. Coverage run: 383 files passed, 2 skipped (385); 5058 tests passed, 49 skipped (5107); coverage 94.06 / 90.72 / 95.85 / 97.71. No-coverage run: 7 files, 20 tests passed. Baseline on main `d428dff` (recon, not re-run): 376 files, 4980 passed, 49 skipped, coverage 94.03 / 90.68 / 95.83 / 97.70. +7 files and +78 tests are W4's; coverage rose slightly; no threshold changed. The 49 skipped need a local chain (Foundry is not installed here). |
| `npm run typecheck -w apps/web` | Exit 0. |
| `npm run lint -w apps/web` (covers `src` and `e2e`) | Exit 0, 64 s. |
| `npm run typecheck -w <p>` for every other workspace that depends on `@ghostpay/chain-adapters`: `amount-blur`, `cli`, `hops`, `hygiene`, `net-transport`, `ops-monitor`, `tx-review`, `ux-vault`, `apps/relayer` | Exit 0 each. |
| `npm test -w <p>` for those nine | Exit 0 each: net-transport 197, hops 61, tx-review 183, cli 1000, ops-monitor 113, hygiene 175, amount-blur 243 (+9 skipped), relayer 470 (+5 skipped), ux-vault 442. No unhandled errors. |
| `node scripts/i18n/check.mjs` | 0 errors, 1025 warnings, the same count as main (the 76 new catalog lines add none). It caught two real problems on the way (Spanish plural category `many`, an over-long Spanish title); both fixed. |
| `node scripts/i18n/extract.mjs` | 2491 keys used, 0 missing from `en.json`. |
| `GHOSTPAY_PAGES_DEV=1 bash scripts/pages/build-pages.sh <dir>` | Exit 0, 32 s. 19 files, release exclusions verified. Used for the size measurements. |
| `node <scratchpad>/scrypt-measure.mjs`, `node --jitless <scratchpad>/scrypt-jitless.mjs 15` and `17` | See `NETWORK_RELIABILITY.md`. |
| `bash scripts/scan-secrets.sh` | "OK: no committed env files or key material found." |
| `git diff d428dff..HEAD -- package.json package-lock.json 'apps/*/package.json' 'packages/*/package.json'` | Empty: no new or changed dependency. |
| `git diff d428dff..HEAD` for `scripts/qa/tor-privacy`, `tor-browser-compatibility.yml`, the attempt-journal files | Empty. |
| Search of added TypeScript for `console.`, `debugger`, `TODO`, `FIXME`, `.only(`, `.skip(` | No hits. |

## Methods

- **Test first.** Red runs were watched: the new RPC tests failed against the old client (a no-signal build hung the first
  run until `--testTimeout=3000` was used), the payer-path detail test failed on the generic sentence before the
  `payExec.ts` clause, the release tests failed with `computeReleaseHashOnce is not a function`, the Settings and SlowHint
  tests failed before the code existed.
- **Mutation checks**, each restored afterwards, every mutant caught: submissions retried again (resilience and torlike
  suites fail; the web sweep tests fail with "expected 4 to have length 1"); a cancel marking the endpoint suspect;
  `Retry-After` ignored (4 tests); `raceAbort` removed; a second attempt scoped differently (5 payer tests); `isAbortSignal`
  returning false; `outcomeUnknown` dropped from the copy; Settings ignoring the classification (7 tests); `captureUserMessage`
  reverted (2 tests); the minutes threshold removed (2 tests); Home calling the uncached read (fails "expected 1 time, got 4").
- **Property and hostile-input tests.** fast-check properties on backoff bounds, `Retry-After` parsing and copy
  sanitisation; hostile `failure` objects (throwing getters, wrong types, NaN, negative, infinite, out-of-range status);
  a hostile `res.headers` getter in the transport; abort racing a failure; a malformed base URL in the release read.
- **Differential self-review** of `git diff d428dff..HEAD` before the two docs were added (33 files, +2221 / -57): additive and default-preserving in
  `rpc.ts`; one behaviour change on purpose (no resend of submissions); no debug output; no dead code; every new string
  classified in `securityKeys.ts`.
- **Secret hygiene.** Failure facts carry no URL, body, header or node text. Tests plant `SECRET-ACCESS-KEY-123` in URLs
  and error messages and assert it never appears in rendered text. The release memo keys on the resolved script URL so the
  document fragment (which can hold an invoice link) is not kept.
- **Supply chain.** Zero new or changed dependencies. The `@ghostpay/net-harness` alias in `packages/chain-adapters`
  (`vitest.config.ts`, `tsconfig.json`) is test-only and changes no `package.json` or lockfile.

## Defects found and fixed

| Defect | Severity | Fixed | Evidence |
|---|---|---|---|
| `eth_sendRawTransaction` was retried like a read: a response later than the deadline made the client send the same signed transaction 3 times | High (duplicate submission risk on slow circuits) | Yes, `1a8b089` | Measured 5 requests and 3 sends on main; tests pin 1. |
| `Retry-After` ignored; the client retried a 429 after 100 to 200 ms | Medium | Yes | Waits were 100, 100, 200 ms; now 2000 ms for `Retry-After: 2`, no retry past 30 s. |
| Every transport failure rendered "Blocked by a safety check (RPC_FAILURE)" | Medium (misleading) | Yes, `89c0f1b` | `captureUserMessage` tests. |
| `pay.noWallet` told people to install a wallet | Low (invites a protection change in Tor Browser) | Yes, `8c4a459` | `NoWalletNotice` tests. |
| Home re-downloaded the 1.5 MB entry bundle on every mount | Medium (Tor bandwidth) | Yes, `460cb79` | 4 fetches became 1. |
| `raceAbort` left a rejected transport promise unhandled when the signal was already aborted | Low (latent; made the chain-adapters run exit 1 while every test showed green) | Yes, `7c754a0` | `/tmp/W4-ca-test-2.log` (red) then `/tmp/W4-ca-test-3.log` (exit 0). |
| A profile that lost its storage can pay the same invoice twice | High | **No, characterised and documented** (journal files belong to #886, #908, #1000) | `KNOWN GAP` test; owner decision below. |

## UNVERIFIED

- Anything in Tor Browser at Standard, Safer or Safest, and anything on the live Tor network.
- Whether Safer or Safest makes scrypt at 2^17 take tens of seconds. The 37.7 s figure is V8 `--jitless`, a proxy.
- Which compression encoding the static host serves; real transfer time of the 1.5 MB entry chunk over a circuit.
- Whether a real circuit's failure modes (for example a half-open connection that never resets) match the harness's `hang`.
- The `wss://` wording is true of the shipped transport (`fetchTransport` rejects non-http(s); `docs/pages/tor-rpc-compatibility.md`
  already says so). Checked by search, not by a browser run: no `WebSocket(` in non-test sources under `apps/web/src` and
  `packages/*/src`, and no `WebSocket` string in the built entry chunk (0 matches).
- The Spanish, Japanese and Arabic strings are machine-drafted and unreviewed. The critical ones stay English at runtime
  (`SECURITY_KEY_GROUPS`) until a native review.
- Screen-reader behaviour of the slow hint, the field notices and the no-wallet notice was reasoned from markup (status
  region reused, `aria-describedby` on the field, `role="note"`) and tested with Testing Library roles; no assistive
  technology was run.

## Limitations

- Loopback and fakes cannot show Tor's latency distribution, rate limiting by exit address or captchas from real providers.
- Reads under a hard outage still cost four requests (the chain re-check is kept for security).
- The payer path's verification polling (about 26 fixed-interval requests) is unchanged: `wallet.ts` is not W4's file.
- `WalletAttempts.tsx` and `RegistryView.tsx` keep their own no-wallet text.
- Slow-operation hint exists for the Settings RPC test only. Scan has its own progress text; the KDF flows have none.

## Files outside the paths W4 owns (shared files, kept minimal and additive)

`apps/web/src/lib/errors.ts` (one branch in `captureUserMessage`), `apps/web/src/lib/payExec.ts` (5 lines in
`postBroadcastDetail`), `apps/web/src/views/Pay.tsx` (one component mount and one comment token),
`apps/web/src/views/Pay.test.tsx` (assertions added to one test), `apps/web/src/views/Settings.tsx`,
`apps/web/src/views/Home.tsx` (two lines), `apps/web/src/lib/release.ts`, `apps/web/src/i18n/securityKeys.ts`,
`apps/web/locales/{en,es,ja,ar}.json` (19 keys each, inserted after `settings.rpc.secondary.hint`),
`packages/chain-adapters/{src/rpc.ts,src/errors.ts,README.md,DEVIATIONS.md,vitest.config.ts,tsconfig.json}`,
`docs/ai/ACTIVE_WORK.md` (the claim entry).

Expected merge friction: `securityKeys.ts` (W1 appended a `torCompatibility` group at the end; W4 inserted `torNetwork`
before `settingsTrustAndPrivacy`) and the four locale files (different anchors). `rpc.ts` overlaps open PRs #854, #847 and #886.

## Owner decisions

1. Require a verified backup of the attempt journal before a payment starts, to close the storage-wiped gap (with W2).
2. Choose the default per-request deadline for the log scan over Tor once native measurements exist.
3. Pick one owner to reconcile the abort design in `rpc.ts` with #854 (`withSignal`, `ABORTED`) and #847, #886.
4. Move the payer verification loop in `wallet.ts` to deadline-based polling with backoff and cancellation.
5. Whether to cut the chain re-check after a failure from three attempts to one.
6. Add native QA scenarios and workflow trigger paths for the slow-circuit case (proposals in `NETWORK_RELIABILITY.md`;
   `scripts/qa/tor-privacy/**` and the workflow were not edited).
7. KDF progress copy and route-level lazy loading (see `NETWORK_RELIABILITY.md`).
