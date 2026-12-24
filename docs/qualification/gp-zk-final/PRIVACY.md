# GP-ZK-FINAL deliverable 7: privacy report

> **Draft.** Some evidence files cited here (`settlement.json`, `stress.json`, final `fuzz-sdk-*.json`) are still being produced. This banner is removed once every citation has been checked against its file.

GhostPay's shielded pool gives **crowd-dependent unlinking** between a deposit and a later withdrawal. It is not
anonymity. How much it hides depends on how many other deposits could have funded the withdrawal (the crowd), on the
ASP set, on timing and amounts, and on what the network, RPC, relayer and hosting observe. On testnet the crowd is only
other testnet users. Proofs use an `INSECURE-LOCAL` ceremony (X-1), so they say nothing about real-world soundness.

## Privacy findings and their status

| ID | Severity | Leak | Status |
|---|---|---|---|
| GPZK-09 | medium | The crowd gate counted ragequit deposits and labels outside the chosen ASP set, so `CROWD_TOO_SMALL` could be skipped with a smaller real crowd. | Fixed (`estimatePoolCrowd` with `labels`; `prepareWithdrawal` passes the ASP set) |
| GPZK-10 | medium | SP-EXIT refused the depositor as recipient but accepted the depositor as self-submitter (`msg.sender`), which is just as public. | Fixed (`BAD_SUBMITTER`) |
| FSS-1 | medium | A lowercase depositor address in an event (custom `PoolRpc`) bypassed the SP-EXIT depositor guard and the GPZK-10 check. | Fixed (addresses checksummed at `SyncedPool.append`, guard normalises too) |
| GPZK-13 | medium | Ragequitting a change note publicly links the earlier withdrawal (SP-EXIT destination or SP-PAY payment) to the depositor, without warning. | Guard fixed when `synced` is passed (`RELINK_UNACKNOWLEDGED`); mandatory `synced` is D-4. Disclosure fixed (audit privacy-1): N7 copy and SP-RQ `whoSees.public` name the link (pool-sdk DEVIATIONS 31) |
| privacy-5 | low | A payer enabling only SP-PAY was never asked to acknowledge N1–N9 and never warned about ragequit re-linking. | Fixed in `privacy-profiles` (same warnings and acks as SP-EXIT; matches `privacy-pipeline`) |
| privacy-4 | low | The ledger and the dormant disclosure claimed CSP and Tor compatibility. Every proof ran with `'wasm-unsafe-eval'`, which the app CSP lacks, and no Tor Browser run exists. | Claims corrected. `csp-probe.json` shows that the app CSP blocks proving (activation blocker X-4) |
| GPZK-07 | low | A NaN, negative or non-integer `minCrowd` made the crowd gate pass. | Fixed (`INVALID_INPUT`) |
| GPZK-08 | low | An SP-PAY announcement for another asset was accepted. | Fixed when `asset` is passed |

## Disclosures that remain true (what this does not hide)

- Deposits are public: depositor address, amount, time (N-lines in `shielded-pool.md`).
- Withdrawal recipient, amount, relayer fee and time are public. Amount and timing correlation can link a withdrawal
  to a deposit when the crowd is small.
- Self-submitting reveals the submitter address. A relayer sees the request's network origin and timing.
- A ragequit re-links the note, and for a change note the withdrawal that created it, to the depositor.
- RPC providers see which blocks and events the client reads. Hosting sees artifact downloads.
- Browser proving under the app's real CSP does not work today (X-4). Nothing was tested in Tor Browser (X-5).

## Wording checks

- `BANNED_COPY` tests (no "anonymous", "untraceable", "unlinkable", "mixer") pass in the dormant disclosure and the
  SDK copy (`exits-disclosures.test.ts`, `ShieldedPoolDisclosure.test.tsx`).
- `privacy-profiles` claims stay `qualification: 'unqualified'` and `verified: false`.
- The dormant UI and all reports call the result crowd-dependent unlinking and avoid stronger claims.

## Dormancy

No app route reaches the pool. `scripts/pages/verify-pages-site.mjs` keeps the prover and P14 modules out of the Pages
build. The feature flags and the P13 `shielded-zk` mode stay unavailable (`P13_MODE_UNAVAILABLE`).
