# Network reliability under Tor-like conditions

Worker W4, 2026-12-16. Branch `tor/w4-network-ux`, base `main` `d428dffc57472149bf64bfced016965a972e3b7a`.
Companion file: `W4_EVIDENCE.md` (commands, counts, results, what is unverified).

## Classification

**Nothing here is Tor Browser or Tor network evidence.** Every measurement was made in Node 22 against a loopback server
or an injected fake transport. "Tor-like" means the faults a slow circuit produces (late answers, hung requests, dropped
connections, 429 with `Retry-After`, a proxy error page), reproduced with `packages/net-harness` and scripted servers.
Real circuits, real exit relays, SpiderMonkey and Tor Browser's Safer and Safest levels were not involved. Where a number
below would differ in Tor Browser, it is marked UNVERIFIED.

## What changed in the RPC client (`packages/chain-adapters/src/rpc.ts`)

All changes are additive and default-preserving. Existing callers compile and behave as before except for the one
deliberate behaviour change in the second row.

| Behaviour | Before (main) | Now |
|---|---|---|
| Cancellation | None. A caller that left (route change, unmount) left requests running. | Optional `AbortSignal`, as the third argument (`request(method, params, signal)` or `{ signal, timeoutMs }`), and as a `createClient` option for the first chain check. A cancel stops waiting at once (also when the transport ignores the signal), is never retried, and never marks the endpoint suspect. |
| Transaction submission (`eth_sendRawTransaction`, and any `eth_send*`, `personal_send*`, `wallet_send*`) | Retried like a read: up to 3 sends of the same signed bytes after a timeout or drop. | **Never retried.** One request. Failure carries `outcomeUnknown: true`: the node may have received it. The caller must look the transaction up by hash or nonce. |
| Retry wait | Base 200 ms, doubling, jitter. | Same shape with an explicit cap (`maxDelayMs`, default 30 s). Full jitter: `random * min(cap, base * 2^attempt)`. |
| `429` / `Retry-After` | Ignored: the client retried after 100 to 200 ms. | Honoured. `Retry-After` is a floor on the wait (delta-seconds or HTTP date, capped at 24 h when parsed). A wait longer than `maxRetryAfterMs` (default 30 s) is not waited out: the request fails at once and the error reports the wait. |
| Failure facts | One generic `RPC_FAILURE`. | `ChainAdapterError.failure`: `{ kind, httpStatus?, retryAfterMs?, attempts, outcomeUnknown }`. Sanitized: no URL, body, header or node text. Kinds: `timeout`, `network`, `cancelled`, `rate-limited`, `http`, `rpc-error`, `invalid-response`. |

Unchanged on purpose: the 10 s per-request deadline, 2 retries (maximum 5), the 2 MiB response cap, and the chain-id
re-check after any transport failure and every 60 s. The re-check is a security property (a reconnect may reach a
different backend), so it stays.

A latent defect found while running the full chain-adapters suite and fixed in `7c754a0`: when the caller's signal was
already aborted by the time the transport call returned and that call then rejected, the rejection had no handler and
Vitest reported an unhandled rejection (exit code 1 with every test green). In a browser it would have been an
`unhandledrejection` event. The rejection is now consumed; the caller sees the cancel.

## Request amplification, measured

One user action, after the node's state changed, counting requests the node sees. Loopback, Node 22, 10 s default
deadline replaced by 80 ms where a deadline is needed. `main` is `d428dff`. Source: `/tmp/W4-measure.txt` (a temporary
harness that was removed from the tree; the same scenarios are pinned by `rpc.torlike.test.ts`).

| Scenario | main | W4 |
|---|---|---|
| Healthy read | 1 request | 1 |
| One dropped connection, then healthy (read) | 3 (`blockNumber`, `chainId`, `blockNumber`) | 3 (unchanged: the re-check stays) |
| Node gone (read) | 4 (`blockNumber`, 3 x `chainId`) | 4 (unchanged) |
| Read answered 400 ms late, deadline 80 ms | 4 | 4 (unchanged) |
| **Submission, node gone** | 4 (`sendRawTransaction`, 3 x `chainId`) | **1** |
| **Submission, 503 every time** | 4 | **1** |
| **Submission, first attempt dropped, node alive again** | 3 requests, **2 sends of the same raw transaction** | **1 send** |
| **Submission answered after the deadline** | 5 requests, **3 sends of the same raw transaction** | **1 send** |
| Read, 429 with `Retry-After: 2`, always | 4 requests, waits 100, 100, 200 ms | 4 requests, waits **2000, 2000, 2000 ms** (the provider's request is respected) |
| **Read, 429 with `Retry-After: 3600`** | 4 requests in 400 ms | **1 request**, fails at once, error reports the wait |

What this shows and what it does not:

- The important reduction is for submissions. On main, a slow circuit that answered after the deadline made the client
  send the same signed transaction three times. That is now one send plus an "outcome unknown" error.
- Reads under a hard outage still cost four requests (one request plus three failing chain re-checks). It could be
  reduced by failing the re-check once and not three times; that touches the chain-identity loop and is left as a
  proposal (see "Owner decisions").
- Honouring `Retry-After` makes a rate-limited read slower, not cheaper in request count. It is the polite behaviour and
  avoids hammering a provider that is already refusing a shared exit address.

## Submission safety: what protects a person from a second payment

Proved with tests (Node, jsdom; not Tor Browser):

| Interruption | Result | Test file |
|---|---|---|
| RPC check after a wallet broadcast times out, drops, is rate limited, returns 503, or returns a proxy page | The hash is kept, the wallet is asked once, the message says not to send again and why the check failed, and a reload cannot offer the payment again. | `apps/web/src/lib/torNetwork/interruptedSubmission.test.ts` |
| Double click while verification hangs | One wallet request. The second click is refused before any wallet call. | same |
| Reload while verification hangs | The new page refuses and shows the recorded hash. | same |
| Reload while the wallet prompt is open | An `unknown` attempt blocks a second prompt for the same invoice. | same |
| Session ends while the prompt is open | No second prompt. | same |
| Direct sweep: timeout, drop, 429, 503, proxy page on `eth_sendRawTransaction` | Exactly one raw send. `DirectSweepOutcomeUnknownError` carries `expectedHash = keccak256(raw)`. A later lookup by hash (a read, which is retried) settles it. | `apps/web/src/lib/torNetwork/interruptedSweep.test.ts` |

Known gap, characterised by a test rather than fixed (the journal files belong to #886, #908 and #1000):

1. **A profile that lost its storage cannot refuse a repeat.** Tor Browser's New Identity and a restart without
   persistent storage empty the attempt journal. A second payment for the same invoice then reaches the wallet (the test
   `KNOWN GAP` records two wallet sends). The page cannot close this alone; the mitigation is the encrypted journal
   backup W2 owns. Owner decision: whether to require a verified backup of the attempt journal before a payment starts.
2. **The payer path's verification is count-based, fixed-interval polling.** `verifySubmission` makes up to 6
   `eth_getTransactionByHash` reads 1.5 s apart, then `pollReceipt` up to 20 receipt reads 2 s apart (about 26 requests per
   payment). Over a slow circuit a request can outlast the interval, so reads pile up. `wallet.ts` is not W4's file;
   proposal: a deadline-based loop with backoff and cancellation (the new `AbortSignal` support makes this possible).
3. **`WalletAttempts.tsx` and `RegistryView.tsx` still show their own no-wallet text** (`pay.noWallet`,
   `registry.noWallet`). Only the payer view was changed.

## Failure copy

`apps/web/src/lib/torNetwork/networkFailure.ts` turns the sanitized failure facts into copy. The message never contains a
URL, an access key, an error message or a code. A submission whose outcome is unknown never says "try again".

| Failure | Where it shows | Words (English, abridged) |
|---|---|---|
| Timeout | Settings Test; any view that renders `userMessage`/`captureUserMessage`; payer post-broadcast sentence | "did not answer in time. Slow connections, including some Tor circuits, can cause this." |
| Network (DNS, refused, reset, proxy, TLS, CORS) | same | "could not be reached. A browser cannot tell a DNS failure, a refused connection, a network or Tor error and a blocked request apart." |
| Rate limited | same | "is limiting requests. Wait N seconds / N minutes before trying again." (uses the provider's wait when given) |
| HTTP error | same | "answered with an error (HTTP 502)." |
| Non-RPC answer (captcha, block page) | same | "may be a block page, a captcha or a proxy error page." |
| Submission, outcome unknown | any raw `ChainAdapterError` from a send | "may already have been sent. Do not send it again. Look up its hash." |
| `wss://` in an RPC field | Next to the field and on Test | "accepted in this field, but this app contacts RPC endpoints over https:// only." Save is not blocked; `checkRpcUrl` is unchanged. |
| Access key inside an RPC URL | Under the RPC hint | "saved here in plain text and sent to the provider with every request. A network such as Tor can hide your address from the provider; an access key still identifies your account to it." |
| Slow operation | Settings Test status line | "Still working. Requests can take longer on slow connections, including Tor. Keep this tab open." after 8 s. |
| No injected wallet | Payer view | See below. |

The old text for every transport failure was "Blocked by a safety check (RPC_FAILURE)". `captureUserMessage` still returns
that for errors without failure facts and for JSON-RPC errors (the node answered) and for chain-identity refusals.

Outcome vocabulary: pending, completed, failed and unknown already exist as distinct strings (`transaction.phase.*`:
"Waiting for inclusion", "...reports a matching included transaction", "The transaction failed", "The broadcast outcome is
unknown"). W4 did not rewrite them. W4 added the reason a check failed, which was the missing piece.

No wallet (`NoWalletNotice`): "No browser wallet was found, so this page cannot send a payment yet. Some browsers, including
Tor Browser, do not include one. If your wallet is installed but locked, unlock it and reload this page. Otherwise you can
keep reviewing this invoice here. To pay from another browser or wallet, make sure it also connects through Tor or another
network path you trust. If it does not, it shows your network address to every site and RPC provider it contacts. The
invoice link contains a key, so send it to that browser or wallet only over a private channel. GhostPay cannot control how
that browser or wallet connects to the network." (Round 2, F-W4-01: the first text said to open the link "in a browser that
provides your wallet", which would move the key-bearing link to a browser that might not use Tor.) It is an information
notice (not an alert), it asks for no install and no change to a browser protection, and it names no alternative path because none ships: the payer view imports only
`PaymentProofQr` (a proof, not a request), `PlainPaymentRequest` is used by the Solana and Tron views only, and WalletConnect
is not shipped.

## Slow operations: size and compute

Node, one machine (Intel Xeon 2.1 GHz). **Not Tor evidence.** Source files: `/tmp/claude-0/s/569405596831/scratchpad/w4/`.

Entry bundle, lean Pages build of this branch (`GHOSTPAY_PAGES_DEV=1 bash scripts/pages/build-pages.sh`, 19 files):

| File | Raw | gzip -9 | brotli q11 |
|---|---|---|---|
| `assets/index-*.js` (entry, loaded by `index.html`) | 1,540,720 B | 461,306 B | 366,005 B |
| `assets/ar-*.js`, `ja-*.js`, `es-*.js` (loaded only for that language) | 369,862 / 362,291 / 309,100 B | 92,039 / 91,384 / 85,187 B | 72,415 / 71,493 / 69,889 B |
| `assets/jsqr-*.js` | 129,968 B | 46,309 B | 26,144 B |
| `assets/scanner.worker-*.js` | 62,970 B | 22,249 B | 19,549 B |
| Whole site | 2,886,810 B | 833,074 B | not measured |

Which encoding the static host actually serves is UNVERIFIED. The entry chunk is 2,691,817 rendered bytes before
minification, of which `react-dom` is 19.9%, `src/lib` 14.4%, `locales/en.json` 10.6%, `src/views` 10.6%, `src/components`
8.5%, `chain-adapters` 4.8%, `ux-vault` 4.4%, `src/i18n` 4.2% (of which `securityKeys.ts` is 89,685 B), viem 4.0%,
`@noble/curves` 3.9%, `@adraffy/ens-normalize` 1.7%.

The release-hash read (Home) re-downloaded that whole entry chunk on every Home mount (`cache: 'no-store'` by design). That
is fixed (`computeReleaseHashOnce`): one download per page load per fetch function and script URL, shared between callers,
never caching a failure, never keeping the document fragment. `Home.release.test.tsx` shows 4 fetches become 1 across four
Home visits; the mutation that restores the old call fails with "expected 1 time, got 4".

scrypt at the production cost (N = 2^17, r = 8, p = 1, 128 MiB), `@noble/hashes` `scryptAsync` as used by the keystore and
by passphrase invoices:

| Run | Result |
|---|---|
| Node 22 (V8 with JIT), `scryptAsync`, 5 runs | 593 to 850 ms, median 704 ms |
| Node 22, synchronous `scrypt`, 3 runs | 526 to 699 ms, median 685 ms |
| Longest event-loop stall during `scryptAsync` | 37 ms (p99 30 ms). `scryptAsync` yields about every 10 ms, so the page stays responsive. |
| **Proxy only:** V8 with `--jitless`, N = 2^15 | 8,695 ms (185 ms with JIT: 47 times slower) |
| **Proxy only:** V8 with `--jitless`, N = 2^17 | 37,697 ms |

The `--jitless` rows are a proxy for "JavaScript JIT off", not a measurement of Tor Browser. SpiderMonkey's interpreter and
baseline tiers differ from V8's, and which Tor Browser level turns which compiler off was not checked here. Whether Safer or
Safest makes opening a passphrase invoice or unlocking the keystore take tens of seconds is UNVERIFIED and must be measured
natively. If it does, the problem is not responsiveness (the page yields) but silence: a disabled button reading "Opening
invoice…" for half a minute with no explanation.

## Owner decisions and proposals

1. **Default 10 s deadline versus `eth_getLogs` over Tor.** The scan path can request logs up to the 2 MiB cap. A circuit
   with a few hundred kB/s needs several seconds for that body alone. The per-request override (`{ timeoutMs }`) exists now;
   deciding the scan's value needs native measurements. Not changed.
2. **Reads under outage cost four requests.** Failing the chain re-check once instead of three times would cut that to two.
   It touches the chain-identity loop, so it is left for review.
3. **Merge risk with open PRs.** #854 (draft, dirty) also edits `rpc.ts` and the net-transport `fetchTransport`. It uses
   `init.signal` in the transport (compatible), a `withSignal(signal)` client view, an `openSignal` option and an
   `'ABORTED'` error code. #847 and #886 also touch `rpc.ts`. W4's design (third argument, `failure.kind === 'cancelled'`)
   needs a single owner to reconcile. Not resolved by W4.
4. **Deadline-based verification polling in `wallet.ts`** (gap 2 above), for #886 or #1000.
5. **KDF progress copy.** Add a "this step can take a while in browsers with stricter protections" line to the invoice
   passphrase open, keystore create/unlock and tag archive flows. W4's `SlowHint` is network-worded ("Requests can take
   longer"), so it needs its own string. Not done: those views belong to others and the numbers above are a proxy.
6. **Bundle.** The entry chunk carries every view. Route-level lazy loading of Settings, SellerKeys, Scan, Sweep and
   ReconciliationLedger (about 194 kB rendered: 47, 44, 38, 35 and 30 kB) would cut the first load. It adds a new failure mode on a flaky circuit (a
   chunk that fails to load mid-session), interacts with the SRI embedding and CSP checks, and `securityKeys.ts`
   (89,685 B) could load with the non-English catalogs, but it is the fail-closed list for translations. Proposals only.
7. **Native QA harness (`scripts/qa/tor-privacy/**`, not edited).** Proposed scenario: a slow circuit built from the
   net-harness `delayMs` and `hang` modes, asserting that the page produces exactly one `eth_sendRawTransaction` and shows the
   unknown-outcome text. Proposed trigger paths for `.github/workflows/tor-browser-compatibility.yml` (not edited):
   `packages/chain-adapters/src/rpc.ts`, `apps/web/src/lib/torNetwork/**`, `apps/web/src/lib/release.ts`.
8. **Docs not edited.** `docs/pages/tor-rpc-compatibility.md` already records that Settings accepts `wss://` but the fetch
   transport rejects it; W4's copy now says the same to the user.

## Not done

- No WalletConnect and no external-wallet payment link for the EVM payer view: neither ships, and adding either is a new
  custody and trust decision.
- No retry of any submission, by design.
- No measurement in Tor Browser at any level, and none on the live Tor network.
