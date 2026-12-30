# ADR-0032 RAILGUN provider and isolated runtime

Status: **Proposed (2026-12-30).** Needs the owner's acceptance. Until then RAILGUN stays off by default, runs only on a
local chain (31337), and nothing in this record approves a dependency, a licence, a network or a release.

## Context

The owner approved RAILGUN integration for development on 2026-12-29, testnet only and disabled for production
([OWNER_SCOPE_20261229_SUPPLEMENTAL.md](../ai/OWNER_SCOPE_20261229_SUPPLEMENTAL.md)). The SDK cannot run inside the
GhostPay web app as it is:

- The prover stack is GPL-3.0 (snarkjs, ffjavascript, wasmcurves) and the engine needs a GPL-3.0 circomlibjs fork.
  GhostPay workspaces are `UNLICENSED`.
- The engine writes received and sent notes to its database in clear.
- The prover compiles WebAssembly. The app page policy (`script-src 'self'`) does not allow that, and it must not change.
- A network worker does not inherit the page policy. On a host without custom headers it would have open egress.

Two packages also exist for the same protocol: `external-pools-railgun` (route review and emergency exit) and
`settlement-railgun` (the settlement provider flow).

## Decision

1. **Provider.** `packages/settlement-provider` is the neutral contract and `packages/settlement-railgun` is the RAILGUN
   provider. The SDK side is an untrusted port. The provider checks deployment code, calldata, notes, nullifiers, proof
   and fee before a wallet sees a transaction.
2. **Runtime.** The SDK runs only in `tools/railgun-runtime`, a separate npm project with its own lockfile. It builds a
   static page and one worker file. No workspace imports it. The release and Pages workflows do not build or ship it.
3. **Boundary.** The app opens the runtime page in a hidden same-origin frame and talks to it over a versioned, strictly
   checked message protocol. The runtime page has its own policy with `connect-src 'self'`. The app page policy is
   unchanged.
4. **Storage.** Journal, inventory and sessions are stored encrypted by the app. The engine database is stored encrypted
   by the worker and can be rebuilt by a scan. Only WebCrypto is used.
5. **Gates.** A build flag, a pinned runtime hash and an owner approval bound to the exact deployment. Local chain 31337
   is the only chain that can complete a flow. Sepolia is a read-only check. Lean builds refuse the flag and the packages.
6. **Submission.** The user's own wallet submits. GhostPay runs no broadcaster and no server.
7. **Two ports.** `RailgunWalletPort` (external-pools-railgun) and `RailgunEnginePort` (settlement-railgun) stay split.
   A bridge would bring seed and shield keys to the app side and create two duplicate-payment guards for one wallet.

## Exception to ADR-0004 that this record asks for (OD-09)

`packages/settlement-railgun` uses two runtime libraries outside the ADR-0004 list:

| Library | Pin | Licence | Used for |
|---|---|---|---|
| `poseidon-lite` | 0.3.0 | MIT | Recomputes note commitments and nullifiers, so a wrong SDK answer is refused |
| `@scure/base` | 1.2.6 | MIT | Bech32m decoding of `0zk` addresses |

Both are MIT, pinned exactly, already in the lockfile through other packages and listed in `THIRD_PARTY.md`. They are checked
against on-chain and SDK vectors. Without them the provider would have to trust the SDK for these values. The exception is
limited to this package. **It is not granted until the owner accepts this record.** Findings W6-CRYPTO-05 and W6S-03 stay open
until then.

## Not decided here

BN254 (OD-02), distribution of a bundle with GPL code (OD-03), the missing licence of circuits and contracts (OD-03), audit
and trusted setup evidence (OD-04), testnet transactions (OD-06), POI node choice (OD-07) and the approval signature scheme
(OD-13). See [OWNER_DECISIONS.md](../qualification/gp-railgun-01/OWNER_DECISIONS.md).

## Consequences

- A hosted GhostPay build cannot run RAILGUN. The feature is usable only with a locally built runtime on a loopback address.
- App page and runtime share one origin. The boundary limits what the SDK can send. It does not protect against a hostile
  app page or host.
- The worker shares the stored data of the origin: databases, locks and files of the app. Its guards let it use only its own
  database and lock, but they run in the same realm as the SDK and are a second layer. Only a separate origin for the
  runtime would be a hard boundary.
- Every SDK update means a new runtime build, a new pin and a new qualification run.
