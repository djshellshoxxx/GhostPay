# Continuation handoff

Continue from `codex/non-fhe-recovery-publication-20261215`. Code is pinned at
`c665ad22dd242f88e979ca0f36395d5f21b456c1`; later commits carry review evidence.
Base main is `d428dffc57472149bf64bfced016965a972e3b7a`. Read current main
AGENTS/WORKFLOW/ACTIVE_WORK, current PR heads and owner decisions again before
integration. Do not reuse this snapshot as a future ownership assertion.

## Completed increment

- Caught import-write failures now clean attempted writes and verify empty
  disposable storage, or require that target to be discarded.
- Portable restore helper stages privately, bounds work, requires a read-only
  validator, locks keys, and publishes original ciphertext through a qualified
  atomic empty-target contract. Ambiguous outcomes require reconciliation.
- New tests, property cases, bounded mutation controls, two browser engines,
  package checks, interface documentation, threat model and upstream assessment
  accompany the source. Refer to EVIDENCE.md for actual counts and skips.

The helper is exported but has no application caller. No payment, proof system,
wallet UI, durable storage adapter, chain scope, fee policy or activation changed.

## Retained owners and pinned investigation

| PR | Investigated head / state | Preserve ownership |
| --- | --- | --- |
| #1003 | `6f82e97df70c74be6b6c03d616e73f7ad3c186be`, merged | Offline payment review/accounting and existing qualification record |
| #945 | `a9181e171fb03ccdeacf949b81886cf11a662ffc`, open draft | Pool SDK flows/store/sync/recovery, prover and qualification |
| #996 | `4c5d373caa29d7451e02f044db6168649dac9a6f`, open | Planner/manifest, Railgun boundaries, calldata, prover worker, ASP |
| #926 | `0927ed0bf827526c9cffc86722544cf395ebe3dd`, open | Privacy Pools adapter implementation |
| #963 | `ab7a125f13b4b852d9190b11925ee3634c22c50a`, mixed draft | Signed envelopes/proof-browser work; never import the mixed FHE branch wholesale |
| #908 | `d693c7aab2958447b97a0e1eb2ad0729d3a24359`, open | Durable attempt journal, storage/portable boundary and reconciliation |
| #931 / #941 | Open recovery/key-preservation work | Backup data and seller-key/session callers |
| #954 | Open dormant P12 atomic-store work | Candidate existing CAS prior art; coordinate, do not duplicate or mount without its gates |

The old external-pools broad claim #923 was merged. Investigation also checked
broad open PRs; none claimed the changed vault source. The integration lease
was released at generation 90 during investigation, which did not transfer
other owners' paths. All claims here are additive, not reassignment.

## Next tasks in dependency order

1. **CI/FHE-retirement owner:** remove canceled FHE execution from the general
   PR pipeline while retaining ordinary/non-FHE security, lint, build, test and
   release gates. This submission stays draft with `[skip ci]`; do not merge or
   call it hosted-green. After that owner change, refresh main, drop the marker
   through a new commit, and obtain exact-head checks.
2. **Recovery/storage owners:** implement or adapt one existing durable atomic
   encrypted-snapshot target. Evaluate #954's CAS backend as prior art with its
   owner. Prove commit acknowledgement, failure-before/after-commit, two-tab races,
   version changes, quota failure, restart and power-loss semantics. Do not add
   a service or database requirement.
3. **Recovery/application owner:** define expected-record validation from trusted
   encrypted recovery material. Cover missing notes, permitted signer tombstones,
   cache IDs, unresolved exits, incomplete scans and backup freshness limits.
   Preserve old v1 backups. A future authenticated encrypted manifest requires
   a separate versioned compatibility design; do not silently change v1.
4. **Browser/Tor qualification owner:** run the retained harness in Chromium and
   real supported devices; then qualify the actual durable adapter in clean
   profiles, restarts, storage-loss and Tor conditions. The current WebKit run
   is a Linux test engine, not native Safari acceptance.
5. **Journal/wallet owners:** combine the restore receipt with #908's durable
   intent/journal checks and #1004's independent reader. Reconcile current chain
   state before enabling retry. No recovery success may implicitly authorize
   another spend.
6. **Protocol/prover owners:** resolve candidate rail selection, independently
   verified BN254 disposition, exact ceremony/artifact/deployment/audit coverage,
   license obligations, approved Ethereum testnet stablecoin and confidential
   recipient/fee/change enforcement. Keep other protocol changes in their lanes.
7. **Owner activation gate:** select remaining fee basis/rounding/dust/randomness
   and enforcement policy, accept complete wallet/recovery/browser evidence,
   obtain required professional review, then explicitly authorize activation.

## Owner decisions still open

Current authority is [GP-CS-001 revision 3](https://github.com/djshellshoxxx/GhostPay/blob/0799da94a6fb0d4af85570ee7b616238bf2e48d3/docs/ai/GP-CS-001-OWNER-DECISIONS-REV3.md).
RAILGUN is evaluation-only. Exact protocol/deployment/asset and fee enforcement
are unapproved. D5's 100–20,000 ppm range does not settle basis, rounding, dust,
randomness, selective-abort or atomic enforcement policy. This patch selects
none of them. Independent recovery and explicit provider disclosure remain
mandatory; no mainnet, new contracts or confidential activation is authorized.

## Environment and tool continuity

Caveman was already available. A private Trail of Bits skills import was
created from pinned official source; account-wide plugin enablement still needs
the user-facing Install step. Its local instructions were used during this
mission. Seven upstream skills, license, source hashes and host adaptations are
recorded in the setup receipt. Do not claim Slither/Echidna/crytic-compile ran:
they were evaluated and are inapplicable to this TypeScript-only diff.

No professional Trail of Bits audit was performed. All code is dormant,
testnet-scoped engineering; keep existing stop-work decisions and ordinary
payment behavior intact.
