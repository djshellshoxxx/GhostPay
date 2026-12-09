# Handoff: P12 selective disclosure (isolated, dormant), 2026-12-03

- Branch: `future/p12-selective-disclosure-isolated`
- Base main: `09af80e3412f94eda138c331cc270cfe7b6de1aa`
- Code head: `fefc9cff70817f5ed738180939d3cca168b01896`. This handoff is the next commit on top of it.
- Scope: experimental, dormant, unaudited and testnet-only. No app import, route, deployment or fee. Merged to main only as a dormant workspace (see the lead integration note below). Nothing here is audited.

## Allowed paths (exclusive claim, ACTIVE_WORK entry 2026-12-03)

- `packages/selective-disclosure/**`
- `docs/future/modules/P12-selective-disclosure-proofs/**`
- `docs/handoffs/P12_SELECTIVE_DISCLOSURE_*.md`
- Additive rows only, nothing else in these shared files:
  - `package-lock.json` (workspace entry)
  - `THIRD_PARTY.md` (internal package row)
  - `.claude/skills/ghostpay-package-map/PACKAGE_MAP.md` (regenerated)

Never touch:
- `apps/**`
- P14 pool packages (#799 #802–#805 #807 #808 #816, #801)
- `packages/ux-receipts`, `invoice-schema` or `core-crypto` (reuse them read-only)
- CI or workflows
- contracts

## Delivered

| Capability | State |
|---|---|
| S1 `ghostpay.sd.stealth-receipt` v1: DLEQ NIZK (the only ZK component) + EIP-191 control signature + read-only evidence port | Reviewed (AI-assisted; 2 reviews + fuzz, findings repaired) |
| S2 `ghostpay.sd.invoice-fields` v1: salted SHA-256 commitments + issuer/holder signatures, invoice adapter | Reviewed (AI-assisted) |
| S3 `ghostpay.sd.key-possession` v1: EIP-191 possession signature | Reviewed (AI-assisted) |
| Strict canonical envelope, context snapshot, freshness bounded by the challenge, single-use replay store, fixed reason codes, claims and non-claims | Reviewed (AI-assisted) |
| Benchmarks: Node 22 + headless Chromium 158, synthetic data | Measured: medians in ms; see `bench/RESULTS.md` |
| Minimum balance, minimum amount, view-grade receipts, payer receipts, shielded receipts | Blocked (DESIGN §6) |

Documents:
- `packages/selective-disclosure/docs/DESIGN.md`: ADR, catalog, threat model, blockers
- `docs/REVIEW_LOG.md`
- `bench/RESULTS.md`
- `docs/future/modules/P12-selective-disclosure-proofs/REQUIREMENTS.md`: matrix

## Verified (fresh run at `fefc9cff`, this container)

All commands run in `packages/selective-disclosure`:
- `npx tsc -p tsconfig.json --noEmit`: clean
- `npx eslint --config ../../eslint.config.js src`: clean
- `npx vitest run --coverage`: 10 files, 295/295 passed. Coverage 96.71 stmt / 96.51 branch / 99.06 func / 98.71 line; thresholds 95/90/95/95 unchanged.
- `npm run build`: ok.

Repository-level checks:
- `node bench/bench.mjs` and `node bench/browser.mjs`: all assertions pass.
- `bash scripts/scan-secrets.sh`: OK.
- `node scripts/agent/package-map.mjs --check`: current.
- Dormancy: no file outside the package imports `@ghostpay/selective-disclosure`.

Not run:
- The full monorepo suite: the lockfile change widens affected checks to every workspace, so hosted CI on the PR is the gate.
- The anvil and forge suites, since no contracts were touched.
- Any mobile device measurement or human audit.

## Decisions

- No ZK beyond the DLEQ proof. Every other statement is labelled by its real method.
- Noble 2.4.0 only. viem is used as a devDependency, for differential tests only.
- Signatures use EIP-191, not EIP-712, so no typed-data encoder is needed. Wallets that return v ∈ {0,1} are rejected.
- S1 derivation and DLEQ claims require a pinned payee. Announcement authenticity is never claimed.
- A memo containing line breaks is not representable in S2 v1. Invoices with more than about 33 line items exceed the 120-leaf cap.

## Next actions (highest value first)

1. Owner decision: whether F05 should consume this provider. Integration belongs to F05 and stays dormant until then.
2. S3 v2 with an EIP-4361 (SIWE) message, binding the verifier origin. This closes the relay-phishing residual.
3. A reference `AnnouncementEvidencePort` adapter that reads logs through the existing chain-adapters RPC layer, with two-RPC cross-checking and reorg re-verification. It must stay read-only and stay out of the app.
4. S2 v2: an escape scheme for multi-line strings, and chunked attestations for large invoices.
5. A browser network-egress audit (Playwright request interception) and a mobile device benchmark.
6. A human cryptographic review of the DLEQ instantiation and transcripts. Verify the RFC 9497 structure citation.
7. Blocked items: revisit only after P13/P14 qualify commitments or notes, or after a reviewed SNARK/state-proof stack is approved.

## Lead integration note (2026-12-03, integration lease generation 80)

The lead proposes merging this package to `main` as a dormant workspace (lease generation 80 entry in
[`docs/ai/ACTIVE_WORK.md`](../ai/ACTIVE_WORK.md)); the merge is pending the owner's dormant-merge decision D2a, and
this note does not claim the owner has authorized it. In that integration the package is a dormant workspace: no app imports it, nothing activates it, and it ships in no
build. An independent AI review (not a professional audit) found no blocking crypto flaw and one medium issue, M1:
single-use replay keys were retained only until the prover-chosen `expiresAt`. M1 is fixed with regression tests
in the lead's integration commits: retention is now `challengeIssuedAtSec + maxAgeSec + skew + 1`, independent
of `expiresAt`. A second independent review of the first fix (`max(expiresAt, ...)`) found that it could still fail
open when the replay store clock runs ahead of `nowSec`, and let a prover pin store capacity for up to 366 days;
the follow-up commit removes `expiresAt` from the bound so such cases fail closed (`indeterminate`). Still open, and blockers before any mounting: L1 (secrets as raw `Uint8Array`
instead of SecretBox/SecretScalar), L2 (an export guard for stealth receipts), and I4 (do not expose the injectable
RNG to app callers).

## Pre-mount hardening (L1, L2, I4)

Done in the package, still dormant (no app imports it): L1 secrets are `SecretBox` (`@ghostpay/secret-box` 0.1.0
dependency, tsconfig path and vitest alias added); L2 `src/exportGuard.ts` plus required
`acknowledgeSpendKeyExposureRisk: true` and `registry` on `createStealthReceipt`, which is now async and records
before returning; I4 `rng`/`aux` removed from the public API, `proveDleq` no longer exported, internal seams
unexported. Details: `docs/DESIGN.md` section 7, `docs/REVIEW_LOG.md` R-D. Remaining before any mount: the app must
call `reserveStealthKeyExport` in F05/export with a durable, atomic registry (not done, out of scope here), and
`bigint` secret temporaries cannot be wiped.

R-D2 (independent review of `6d44d268`) found the first L2 guard keyed by chain (cross-chain bypass, medium), racy
(check-then-record) and one-directional. Repaired: address-only key with case normalization, atomic two-way marks
(`markIssued`/`markExported`), `RECEIPT_BLOCKED` when the key was exported first. Tests cover both orders and a race. Re-review of the repair: resolved; open
app-side residuals before mounting are per-device marks (restore/eviction), backfilling existing `apps/web`
per-payment exports, and permanent reservations (DESIGN section 7).

## Verified at `787fab7b3f1a9d7f114e33b5bdeaff1062322c3f` (2026-12-03, this container, Node 22.23.5)

This block supersedes the lead note's "Still open ... L1, L2, I4": all three are resolved in the package (lead review
of `1a9eb877..ddc405c1`: no blocking findings); only the app-side residuals in DESIGN section 7 remain, plus the
known L1 residual that `bigint` secret temporaries cannot be wiped.

In `packages/selective-disclosure`:
- `npx tsc -p tsconfig.json --noEmit`: clean.
- `npx eslint --config ../../eslint.config.js src`: clean.
- `npx vitest run --coverage`: 12 files, 331/331 passed. Coverage 96.97 stmt / 96.58 branch / 99.23 func / 98.82
  line; thresholds 95/90/95/95 unchanged.
- Race test mutation check: forcing receipt-first order makes it fail (1 failed / 14 passed), as intended.

Repository level:
- `node scripts/agent/package-map.mjs --check`: current.
- `bash scripts/scan-secrets.sh`: OK.
- Dormancy grep: no file outside the package imports `@ghostpay/selective-disclosure`.

Not run: the full monorepo suite (hosted CI is the gate) and any human audit.
