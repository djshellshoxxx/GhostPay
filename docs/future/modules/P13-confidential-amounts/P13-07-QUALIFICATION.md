# P13-07: real FHE SDK execution and truthful transport (qualification record)

December 4 continuation: [defensive repairs and fresh local evidence](../../../handoffs/P13_FHE_CONTINUATION_20261204.md)
address revoked/queued authority, mutable inputs, recovery integrity, provenance and the runner's final verdict.
The same continuation adds artifact-pin snapshots and an offline representative SDK build verifier. Its pinned
embedded WASM/worker checks pass; actual application/runtime/live-service qualification remains open.
The live qualification and independent-review gates below remain open; the new future-only GP-FP proposals remain held.

Date: 2026-12-04. Branch `claude/pensive-faraday-3p9ji9`, stacked on `fix/p13-844-followup-20261203` (`689cafd1`), which
is stacked on open PR #844 (`d5c08682`). Package: `@ghostpay/confidential-amounts`. AI-assisted work; **not an
independent review.**

## Verdict

| Criterion | Status | Why |
|---|---|---|
| P13-07-A01 real SDK/WASM/artifacts vs pinned approved configuration | **BLOCKED** | No approved settlement protocol (owner decision D1 open), no reviewed FHE key/CRS pin, no network route to the Zama relayer or a Sepolia RPC from this environment, and the independent-review gate before external testnet execution is not satisfied. The local real TFHE workload below does **not** count. |
| P13-07-A02 authority, intent, persistence, session/abort safety, recovery, evidence | **IMPLEMENTED_UNQUALIFIED (partial)** | Lease authority, abort/deadline/epoch checks at every await, config snapshot and response validation are built and tested at the SDK port. Immutable plan/fee binding to a real authorization, P13-06 recovery gates and P13-10 evidence from real effects are not integrated: there is no real effect (the P13 gate still refuses settlement in every configuration). |
| P13-07-A03 measured network behaviour matches disclosures; isolation refused | **IMPLEMENTED_UNQUALIFIED** | Per-job transport isolation is refused (`CAPABILITY_REFUSED`) and listed as `refused`. SDK egress is mapped from source (below). Only the local workload's egress was measured (loopback). Live egress against the relayer, KMS and RPC was not measured. |
| P13-07-A04 stress, real-operation negatives, native browser QA, resource budgets | **Partial** | Seeded stress, fake-port negatives and real local crypto negatives pass. Chromium ran the pinned WASM encrypt-and-prove step. Real-operation negatives against the relayer/KMS, and browser QA of the actual app build on testnet, were not run. |
| P13-07-A05 whole-feature audit repaired and independently re-reviewed | **NOT MET** | Self-review only. Open protocol and external-audit items are listed below. |

Deliverable status: **IMPLEMENTED_UNQUALIFIED** for the adapter controls, **BLOCKED** for qualification. The
production gate was not unlocked; nothing is exported, wired into an app or deployed.

## Dependencies as found

No deliverables named P13-03 to P13-06 or P13-08 to P13-10 exist on main, on #844 or on its follow-up. (The `P13-n`
items in `packages/confidential-amounts/DEVIATIONS.md` are deviation numbers, not these deliverables.) Owner
decisions D1 to D8 in [IMPLEMENTATION.md](IMPLEMENTATION.md) section 8 are still open: D1 protocol, D4 decrypt relayer
exposure and transport, D6 record-key custody and D8 audit scope matter most here. P13-07 therefore uses the existing
CT-1 (Zama) adapter as the candidate path. **That choice is not a protocol approval.**

## What was built (`packages/confidential-amounts`)

| File | Responsibility |
|---|---|
| `src/backends/zama-artifacts.ts` | SDK provenance (versions, lockfile integrity, TFHE/TKMS WASM size and sha256). FHE key/CRS pins (`null` = unreviewed, so refused). `fetchPinnedBlob` sends a GET with no redirect, no credentials, no referrer and no cache. It reads exactly the pinned size (one byte over or under is refused) and checks sha256. Errors carry fixed messages. `assertSdkHandle` checks the chain, `euint64` type, version and non-computed index. `assertInputProof` has a 64 KiB bound. |
| `src/backends/zama-sdk.ts` | Passes `fheEncryptionKey` (verified bytes), pinned `moduleVersions` with `checkCompatibility: 'throw'`, `timeout` and `debug: false` to the SDK relayer. Passes `signal`/`timeout` on each request. No retry setting: the pinned SDK does not forward one (Q-REQ-1). With `open({ fence })` it builds one fenced EIP-1193 provider for the SDK and viem (no viem retries; send/sign/wallet methods refused) and a local account that fences EIP-712 signing and refuses transactions and messages (Q-FENCE-1). |
| `src/backends/zama.ts` | `ZamaSession` methods accept `ZamaRequestOptions` (`signal`, `timeout`). |
| `src/qualification/authority.ts` | `SessionAuthority`: one lease per unlocked session (one SDK instance from open to close), a bounded FIFO queue (max 64), deadline at most 10 min, epoch bump on lock/unlock. An aborted lease stays held until released, so a second SDK instance never starts beside it. |
| `src/qualification/composition.ts` | `createQualificationComposition` requires the `QUALIFICATION_ONLY` marker and a `disclosureDigest` equal to the digest of `QUALIFICATION_DISCLOSURE` together with the exact RPC URL, relayer URL and key origins (consent to the recipient/field list below for those destinations; it identifies what was shown, not proof a person read it). Lease release waits until the session is closed **and** every underlying SDK call (open and each request) has settled, because the SDK initialises lazily on the first request. Decrypt handles are checked (`checkHandle`) before the stealth key is unsealed, a lease is taken or a session opened. Every RPC read and the permit signature inside an operation pass the lease fence (Q-FENCE-1). It refuses mainnet, the local mock and unpinned keys, and snapshots and freezes the config before the first await. It downloads and verifies the key under a lease and returns a `ZamaBackend` (manifest checks) over a `GuardedZamaPort` (lease, races each SDK call against the lease signal, checks every result, closes the SDK on abort, holds the lease through an uncancellable SDK init). `requestTransportIsolation()` always throws `CAPABILITY_REFUSED`. |
| `qualification/tfhe-local.mjs` | Local real-crypto workload (below). |

Not exported (`src/qualification/boundary.test.ts`). The Pages bundle exclusion of `confidential-amounts` and
`@zama-fhe` comes from the follow-up branch (`scripts/pages/verify-pages-site.mjs`).

## Transport and metadata (source inspection of `@zama-fhe/sdk` 3.7.1 / `@fhevm/sdk` 0.13.2)

| Recipient | Receives | Required for |
|---|---|---|
| Zama relayer `https://relayer.testnet.zama.org` | Client IP and timing, `zama-sdk-name`/`zama-sdk-version` headers (sent even with `telemetry: false`). Input proof: ciphertext, ZK proof, contract and user address, chain. User decrypt: stealth address, handles, contract addresses, EIP-712 permit signature, transport public key. Public decrypt: handle. | Input-proof attestation, user and public decryption |
| Threshold KMS / gateway (behind the relayer) | Decryption requests: handles, user address, re-encryption public key | Decryption |
| Configured JSON-RPC (`rpcUrl`) | IP, timing, on-chain reads of the protocol/key version (ACL, KMS verifier, input verifier) at SDK start. **During user decryption: ACL `persistAllowed` reads that pair each ciphertext handle with the user (stealth) address and with the contract address** (`@fhevm/sdk` `checkPersistAllowed`). **During public decryption: an ACL read of the ciphertext handle.** With the qualification fence, every RPC request goes through one fenced EIP-1193 provider (viem `retryCount: 0`); send/sign/wallet methods are refused. | SDK init, user and public decryption |
| Key host (pinned URLs, restricted to the pin's explicit `origins`) | IP and timing (no cookies or referrer). Only when pins exist; the SDK's own `v2/keyurl` lookup is replaced by the pinned key. | Encryption key and CRS |

The SDK exposes no fetch/transport hook for relayer requests, so per-job Tor/circuit isolation cannot be applied from
the page. It is refused. A callback or an ordinary HTTP connection is not isolation evidence, and no hosted proxy was
added. Process-level isolation (Tor Browser, one circuit per tab) is outside this package and unqualified.

## Evidence

Environment: Linux x64 cloud container, Node 22.23.5, Chromium 158.0.8127.36 (headless, not cross-origin isolated, so
single-threaded WASM). No network route to Zama or Sepolia.

- Unit, negative and boundary tests: `npm test -w packages/confidential-amounts` (results in the PR).
- **Seeded synthetic stress (volume, local, no provider):** `authority.test.ts`, seed `0x1307`, 20,000 requests, queue
  limit 8, deadline 50 ms. It mixes random cancellations, locks and 60 ms stalls. One run: 8.8 s,
  heap delta 7.4 MB, peak active **1**, peak queue **8**. Outcomes: 2,239 ok, 16,861 `QUEUE_FULL`, 268 `CANCELLED`,
  243 `TIMEOUT`, 389 `SESSION_LOCKED`, 0 raw errors. Also 500 lock/unlock cycles with no leftover timers or leases.
- **Fake-port negatives (semantic):** wrong chain, wrong ciphertext type, malformed proof, out-of-range decrypt,
  malformed public proof, denied/expired-permit/KMS-unavailable errors (fixed messages, no raw text), unpinned and
  tampered key artifacts, locked session, cancel mid-request (late result discarded, session closed), lock mid-request,
  hung request (`TIMEOUT`, SDK closed), hung init (lease held, no second instance), concurrent encrypt/decrypt (max 1
  live SDK session; excess refused), manifest mismatch before any SDK session, config mutation after snapshot.
- **Representative bounded real crypto** (`node qualification/tfhe-local.mjs <out> --browser`):
  [evidence/p13-07-tfhe-local-20261204.json](evidence/p13-07-tfhe-local-20261204.json). It uses the pinned
  `@fhevm/sdk` TFHE 1.5.3 WASM (sha256 `dd349c2e…01ec`) with a **local** key and a **local 64-bit CRS**. It runs a ZK-proven
  u64 encryption bound to fhEVM-style metadata, then verify, expand and decrypt. In Chromium, the pinned WASM is fetched,
  hash-checked and encrypts with a proof; Node verifies and decrypts the browser's output. Real verification refuses
  a wrong user, wrong contract, wrong chain, wrong public key, a tampered proof and a truncated proof. Egress was
  loopback only. **The network CRS has capacity 2048, so proof cost on Sepolia will differ. This is not A01 evidence.**
  Recorded run, single-threaded: WASM init 28 ms. Node encrypt+prove of one u64: 10.5 to 11.7 s (3 runs). Local
  verify+expand+decrypt: 22 to 26 s (the coprocessor role; local server key 5.4 s). Local CRS generation: 52 s.
  Node RSS peak: 354 MB. Chromium: fetch, hash-check and init of the pinned WASM took 64 ms; encrypt+prove took 7.8 s.
  The JS heap reading of 3.5 MB excludes WASM linear memory. Sizes: local public key 33,018 B, 64-bit CRS 3.43 MB,
  proven list 18,794 B.

## Qualification gaps (explicit)

- **Q-ART-1** No reviewed key/CRS pin: Sepolia `publicKey`/`crs` are `null`, so the composition refuses.
- **Q-ART-2** `@fhevm/sdk` caches the key process-wide, keyed by runtime and relayer URL, and the first write wins. A
  pinned key only takes effect if no unpinned client in the same page/process wrote first. Run qualification in a
  fresh page/process. Whether the SDK still calls `v2/keyurl` when a key is supplied was not observed at runtime.
- **Q-ART-3 — partially addressed offline.** The SDK checks its bundled WASM internally, and the lockfile pins the
  package. The continuation's `qualification/browser-artifacts/` fixture builds a representative SDK graph and
  verifies actual emitted gzip/base64 WASM and embedded thread-worker bytes, separately in main and offload graphs.
  The 14-file output passed five required-artifact checks and eight real-output negative cases; seventeen verifier
  regressions pass. [Evidence](evidence/continuation-20261204-browser-artifacts.json) records source/build hashes,
  bundled alternate versions and the existing `node:url` browser-externalization warning. This is static integrity
  evidence for that isolated graph: it neither executes the SDK/worker nor proves runtime version selection.
  Exact application-build verification, worker execution and live SDK qualification remain open. It is not A01
  evidence against an approved network configuration and does not change any settlement gate.
- **Q-INIT-1** SDK init (protocol-version reads, key import, WASM load) runs lazily on the first request, takes no
  signal or timeout and memoizes a rejected init. The composition rejects the caller at the deadline, closes
  (terminates) the SDK and holds the lease until every underlying call has settled. If termination does not settle
  it, the lease stays held and later requests time out in the queue. Corrected after the 2026-12-04 review: the first
  version released the lease on close even with a request unsettled.
- **Q-NET-1** Per-job transport isolation is refused (no SDK hook). Live egress, redirect and caching behaviour against
  the relayer/KMS/RPC is unmeasured.
- **Q-NET-2** (2026-12-04 re-review on `61f65ec2`) The pinned origins and byte limits bind only the key downloads,
  which GhostPay fetches itself. The SDK's own relayer requests use the global `fetch` with default redirect handling
  and parse JSON responses without a size bound. No SDK hook exists, so this is disclosed (`notProvided`) and not
  claimed as enforced.
- **Q-FENCE-1** (2026-12-04 re-review) Revocation inside one operation: the SDK gets a fenced EIP-1193 provider as
  `chain.network` and the viem clients use it. Every RPC read (protocol, ACL) checks the lease before it is sent,
  whether made on the main thread or proxied from the SDK worker. The EIP-712 permit signature also checks it first.
  A check fails on cancel, lock, a stale epoch or an elapsed deadline (even before the timer runs). Relayer POSTs and
  polls cannot be fenced this way. They receive the lease `AbortSignal`, and `@fhevm/sdk` refuses to start a request
  on an aborted signal and aborts one in flight. Transactions and message signatures are refused. Verified with fakes
  only; the real SDK's step order was not observed live.
- **Q-REQ-1** Corrected after the 2026-12-04 reviews: `@zama-fhe/sdk` 3.7.1 forwards only `timeout` and `debug` to
  relayer requests, so a `fetchRetries` option is silently ignored (the first version passed `0` and claimed zero
  retries). `@fhevm/sdk` 0.13.2 defaults apply. `FETCH_RETRY = 3` counts total attempts (`attempts >= 3` stops), so
  each relayer POST or poll is tried at most 3 times on a network error, which is 2 further attempts, 1 s apart.
  HTTP 429 replies and pending jobs are retried after `Retry-After`, up to `MAX_POST_RETRY`/`MAX_GET_RETRY` = 1,440
  rounds, bounded by the request timeout. JSON-RPC has no retries (`retryCount: 0`), and each key download is one
  request. Automatic resubmission is therefore possible and is
  disclosed, not prevented. Actual transport request counts were not measured. Relayer-side idempotency of
  input-proof requests is unknown.
- **Q-THREAD-1** `offloadEncrypt` and thread settings use SDK defaults. The authority serializes GhostPay requests, but
  the SDK's internal worker and WASM threads were not measured on a real session.

## QA gaps (2026-12-06 read-only QA, still open)

These items could not be closed from a sandbox with no route to the relayer, RPC, KMS or Sepolia. Nothing below is
claimed as met.

- **P13-07-A01 (real SDK against the pinned approved configuration).** Missing evidence: a run against the approved
  network key and CRS. The Sepolia key/CRS pins are `null` (Q-ART-1), so the composition refuses. The local TFHE
  workload uses a local key and CRS and is not A01 evidence.
- **SPEC A03 (conservation and range).** Present: plan-level cleartext arithmetic (`units.ts`, fuzz tests), which the
  code itself labels as not a proof. Missing: any independent range or conservation check over ciphertexts or
  proofs. No verifier exists (`P13_COMMITMENT_ZK_UNAVAILABLE`).
- **SPEC A08 (key and witness trace, no plaintext to unauthorized infrastructure).** Present: fake-port and
  loopback-only egress observations and ciphertext-only local storage. Missing: a real relayer, RPC or KMS egress
  trace (Q-NET-1, Q-NET-2), which needs an authorized testnet run.
- **SPEC A07 beyond local recovery.** Added since: outage tests for encrypted backup, restore and reload
  reconciliation with the network and the storage port failing (`outage.recovery.test.ts`). Still missing: recovery
  after a real protocol outage or device loss, and any funds-recovery claim (recovery by rescan is untested here).
- **On-chain evidence not run in the QA sandbox.** The `confidential-contracts` hardhat suite (router, chain guard,
  fee-split fuzz) and `forge fmt` could not run because the compiler download host was blocked and no native solc
  0.8.28 was present. Contract-side fee evidence therefore rests on CI, not on that run.
- **P13-07-A05 (independent re-review).** Not met; reviews so far are self-run or AI-assisted.

## Runbook for a later authorized testnet qualification (not executed)

Each step needs the authorization named in it. None was given or assumed here.

1. Owner: approve D1 (protocol), D4 (relayer exposure and transport disclosure) and the independent-review scope (D8),
   or record an explicit override of that gate.
2. Reviewer: from a reviewed source, record Sepolia key/CRS ids, URLs, sizes and sha256 in `CT1_FHE_KEY_PINS`, confirm
   `tfhe`/`kms` module versions, and pin manifest code hashes (CT-08).
3. Owner: approve the environment's network egress to exactly `relayer.testnet.zama.org`, the key host and one Sepolia
   RPC. No hosted proxy.
4. Owner: separately authorize any Sepolia test-asset action (deploy, wrap/deposit, transfer, unwrap). Use test
   identities only and no real funds. Selecting a confidential mode must not wrap or deposit by itself.
5. Run the composition in a fresh browser page: prepare, then explicit authorization, then encrypt with real input
   proof, then (if authorized) the test-asset effect, then user decryption, then unwrap/finalization. Capture
   sanitized HAR/egress, artifact hashes, provider versions, receipts and P13-10 evidence. Repeat each negative case
   live once (no bulk load against the provider).
6. Independent re-review, then update this record.

## 2026-12-08 P13-TFHE-QA qualification infrastructure & evidence hardening

See [docs/handoffs/P13_TFHE_QA_20261208.md](../../../handoffs/P13_TFHE_QA_20261208.md) and `DEVIATIONS.md` item `P13-32`.
Without modifying `packages/confidential-amounts/src/**` or activating FHE settlement (`P13_SETTLEMENT_DISABLED`), the
TFHE local qualification harness (`packages/confidential-amounts/qualification/tfhe-*.mjs`) was hardened and reconciled:

- **Historical evidence reconciliation:** [`reconciliation-20261208.{json,md}`](evidence/reconciliation-20261208.md) preserves
  and classifies `p13-07-tfhe-local-20261204.json` (`LEGACY_INCOMPLETE_SCHEMA_V0`, rejected by `assertTfheQualification` due to
  missing top-level `nodeVerifiedAndDecrypted`) and `continuation-20261204-tfhe-local.json` (`LEGACY_UNVERSIONED_STALE`,
  unpinned v0 schema, ephemeral localhost port leak, missing `seed`/commit/lockfile bindings), plus shallow-clone-safe
  [`browser-artifacts-20261208.json`](evidence/browser-artifacts-20261208.json). Historical JSONs remain untouched.
- **Hardened v2 qualification tooling:** Schema `ghostpay.p13.tfhe-local-qualification/v2`, SHA-256 integrity sealing and
  `tfhe-verify.mjs`, exact git-commit/lockfile/SDK/TFHE-v1.5.3-WASM provenance pins, canonical strict proven-list
  deserialization (`deserializeStrictProvenList`) containing the upstream `tfhe` v1.5.3 `safe_deserialize` trailing-byte
  acceptance (`paddedProof` defect found during fuzzing), atomic round checkpointing with lock-guarded `--resume`, bounded
  sanitized diagnostics, deterministic SHA-256 seeds, `SharedArrayBuffer` atomic worker stop flags, and an offline CI
  workflow (`.github/workflows/p13-tfhe-qualification.yml`).
- **Published 2026-12-08 local evidence (local disposable keys & 64-bit CRS only; zero real funds or live relayer/KMS/RPC):**
  - Fuzzing ([`tfhe-fuzz-20261208.{json,md}`](evidence/tfhe-fuzz-20261208.md), seed `20261208a1b2c3d4e5f60718293a4b5c`):
    `100,000` lightweight malformed inputs, `1,000` receipt corruptions, `100` real TFHE cryptographic negatives + `4`
    boundary controls (`0` failures post-fix; pre-fix finding archived at
    [`tfhe-fuzz-padded-proof-finding-20261208.{json,md}`](evidence/tfhe-fuzz-padded-proof-finding-20261208.md)).
  - Runtime & Browser QA ([`tfhe-runtime-browser-qa-20261208.{json,md}`](evidence/tfhe-runtime-browser-qa-20261208.md)):
    verified real TFHE WASM on Node `v22.23.5` + Chromium `159.0.8154.6` ([`tfhe-local-20261208.{json,md}`](evidence/tfhe-local-20261208.md)),
    Firefox `159.0` ([`tfhe-local-firefox-20261208.json`](evidence/tfhe-local-firefox-20261208.json)),
    WebKit `27.2` ([`tfhe-local-webkit-20261208.json`](evidence/tfhe-local-webkit-20261208.json)), and
    Node `v24.23.0` + Chromium `159.0.8154.6` ([`tfhe-local-node24-20261208.json`](evidence/tfhe-local-node24-20261208.json)),
    plus `npm run test:browser -w @ghostpay/confidential-amounts` (Chrome `158.0.8127.36`, `25/25` two-tab CAS races, `0`
    foreign requests). Tor Browser remains explicitly **`unqualified`** (absent in VM; Chromium never substituted).
  - Stress & Fault Injection: `50/50` interrupt/recovery scenarios
    ([`tfhe-interrupt-recovery-20261208.{json,md}`](evidence/tfhe-interrupt-recovery-20261208.md): `45` synthetic + `5` real
    TFHE-WASM `SIGTERM`/`SIGINT`/`SIGKILL`), concurrency `1, 2, 4, 8`
    ([`tfhe-concurrency-20261208.{json,md}`](evidence/tfhe-concurrency-20261208.md): `1/1`, `2/2`, `4/4`, `8/8` passed,
    `342–2,541 MB` RSS), and `100/100` bounded resumable real TFHE rounds
    ([`tfhe-stress-100rounds-20261208.{json,md}`](evidence/tfhe-stress-100rounds-20261208.md): `7` slices, `resumeCount=6`,
    `0` duplicates/failures, `879–909 MB` RSS, `8/8` negative checks).
  - Sustained 2-hour soak (initial [`tfhe-sustained-assessment-20261208.{json,md}`](evidence/tfhe-sustained-assessment-20261208.md) ->
    extended [`tfhe-sustained-assessment-20261209.{json,md}`](evidence/tfhe-sustained-assessment-20261209.md) and
    [`tfhe-soak-2h-20261209.{json,md}`](evidence/tfhe-soak-2h-20261209.md)): launching with `--max-rss-mb 6000` caught
    and fixed `rssPeakMB is not defined` in `tfhe-runner.mjs` (`b49ac28c`, TDD `84/84`). A subsequent `245`-round soak
    (`c=2`, `crsBits=64`, Chromium `159.0.8154.6`, `8/8` neg, verified digest `76a5d913…`) ran `8,037 s` (`2.23 h`) active
    (`8,294.4 s` wall) across `15` slices (`4` host `SIGKILL` recoveries at `589.4–590.0 s` + `10` `--duration-seconds 500`
    budget stops + final pass), holding steady `881–904 MB` RSS with `0` duplicates/failures. Single-process uninterrupted
    2h execution stays **`partial`** (`590 s` container kill limit); resumable 2h (`245`-round) execution **passed**.

**Unchanged live gates:** `P13-07-A01` (Sepolia 2048-bit key/CRS, relayer, KMS, RPC), `P13-07-A05` (independent external
audit), Tor Browser execution, and an uninterrupted single-process 2-hour soak remain open/blocked, and **P13 FHE settlement remains disabled**.
