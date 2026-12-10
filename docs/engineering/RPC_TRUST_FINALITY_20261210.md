# RPC trust and payment finality (EVM-1): scope, threat model and evidence, 2026-12-10

Task GP-RPC-TRUST-FINAL, subcomponent F1. Branch `claude/quirky-hopper-25407u`, PR
[#955](https://github.com/djshellshoxxx/GhostPay/pull/955). Claim: `docs/ai/ACTIVE_WORK.md`.
Testnets only. Nothing here is audited; the reviews below are AI-assisted and self-run.

## 1. Why this subcomponent

The RPC trust mission was already owned in parts when work started. Open PRs edit the core RPC files:
#886 (C01: cancellation and receipt checks in `rpc.ts`, `payments.ts`, `wallet.ts`, `WalletAttempts.tsx`),
#906 (batch 3), #940 (C08: `verify.ts`, `deepscan.ts`, scan discovery), #951 (send path), #920/#947 (sweep) and
#908 (journal). No open PR touched a finality module, `packages/chain-adapters/src/index.ts` or
`apps/web/src/lib/attemptStatus.ts`. Research item EVM-1
(`docs/research/2026-11-03-claude-handoff/01-evm-payment-correctness.md`) was unimplemented: it asks to keep
inclusion, GhostPay's accepted depth and the protocol `finalized` marker apart, and to report a declared depth
result when a provider cannot answer the tag, never an unlabelled claim of finality. That is the largest
independent piece of the approved feature, so F1 took it. The integration lock was released (generation 83).

## 2. Threat model

What a client can check on its own, and what it has to take from the RPC:

| Claim | Checked locally | Trusted from the RPC |
|---|---|---|
| Receipt belongs to the transaction | hash binding in `wallet.ts` and `attemptStatus.ts` | that the receipt exists at all |
| Block hash and number are well formed | strict parsers (`parseTaggedBlock`, `parseQuantity`) | that the block is on the canonical chain |
| Confirmations | `head - n + 1`, head bounded by `MAX_PLAUSIBLE_HEAD` | the head itself |
| `finalized` / `safe` coverage | marker number and hash parsed; the marker block is read again by number and must match | that the marker reflects consensus |
| Reorganisation | two reads at the height must name the same other hash | both reads |

An RPC that lies consistently can still fake every row of the right-hand column. Several providers that agree
show consistency, not authenticity: they may share a backend or be wrong together. Agreement is only ever used
to refuse a stronger answer, never to grant one. The defence against a lying RPC is the user's own node or a
light client, both outside this subcomponent.

Attacks considered and the answer:

- Stale or lagging backend behind a load balancer: markers above the head, or `safe` below `finalized`, are
  dropped. The answer falls back to depth only with the protocol marker shown as `unavailable`.
- One stale read reporting a different block: `changed-during-read` (unknown), not `reorged`. A real reorg
  needs two reads naming the same other hash. In the wallet resolver, a `reorged` answer while the transaction
  and receipt still agree on the block is an RPC error, so a stale backend cannot produce "nonce consumed" and
  push the user towards paying twice.
- A forged covering marker (a `finalized` tag naming a hash that is not at that height): `marker-contradiction`.
  This is a consistency check, not an ancestry proof.
- Absurd heads (above 10^10): `implausible-head`. A head behind the inclusion: `head-behind-inclusion`.
- One provider claiming a reorg while others see the block: `providers-disagree` (unknown). A liar can lower the
  combined answer, never raise it or force a reorg.
- A caller passing a forged assessment into `combineAssessments`: refused (`INVALID_INPUT`).
- Cancel: checked before every read, after it, in every catch path and before returning. No read is issued after
  the cancel (microtask sweep test).

Unknown is never turned into success. Every failure maps to `unknown` with a reason and zero confirmations.

## 3. Design

`packages/chain-adapters/src/finality.ts`, exported from the package index:

- `finalityPolicy(chain)`: the declared policy `{ chainId, depth }` from `chain.finalityDepth`; refuses a depth
  that is not a positive safe integer.
- `assessInclusion(client, inclusion, policy, { signal })`: reads in a fixed order (block at height, `finalized`
  tag, `safe` tag only if needed, head, marker block if it is above the height, block at height again).
  Statuses: `unknown` and `reorged` (negative), then `included` < `accepted` (GhostPay depth reached) < `final`
  (depth reached and the `finalized` tag covers the block). The protocol marker is reported separately:
  `unavailable` < `none` < `safe` < `finalized`.
- `combineAssessments(list)` and `assessInclusionAcross(clients, ...)`: the weakest answer wins and the result
  does not depend on order.

Integration: `apps/web/src/lib/attemptStatus.ts` (payer wallet attempts) now gets confirmations from the
assessment and returns it as `finality`. Unknown chains, unknown assessments and inconsistent reorg answers are
RPC errors. The field is optional so that #886's tests still compile; a missing field means unknown. Making
seller-side `payments.ts` and the `WalletAttempts.tsx` label use it belongs to the owner of those files (#886).

### `finalized` / `safe` tag support (research, 2026-12-10)

| Chain | Tags | Basis |
|---|---|---|
| Sepolia | supported | geth source |
| Base Sepolia, OP Sepolia | supported | op-geth source |
| Polygon Amoy | supported | bor source |
| BSC testnet | supported | bsc source |
| Arbitrum Sepolia | UNVERIFIED | docs host blocked from this session |
| Avalanche Fuji | UNVERIFIED | docs host blocked from this session |

A chain that answers `null` or an error gets `protocol: 'unavailable'` and can reach at most `accepted`, never
`final`.

## 4. Donor PR containment

| PR | Finding |
|---|---|
| #298 | already on main (receipt hash binding in `wallet.ts`) |
| #836 | contained in #906 |
| #854 | behaviour contained in #886 (different cancellation design) |
| #781, #769, #771, #784 | ancestors of #818 |
| #852 | #818 plus 4 commits; needs #818 replayed first |
| #228 | unique and incomplete; needs an own-node feature that is not on main |

Unique RPC-trust work still outside main: #781 (finality after evidence, `MAX_PLAUSIBLE_HEAD` use in
payments, finality disagreement), #769/#771 (`beforeSend` consent recheck), #228 (per-dispatch own-node guard).
There are two incompatible cancellation designs (#886/#854 `withSignal`/`ABORTED` and #818
`request(signal, beforeSend)`); choosing one is for the owners. This document is not a consolidation ledger; the
ledgers of #907, #952, #906 and #380 stay authoritative.

## 5. Findings for other owners (not changed here)

From the RPC inventory review. These are reports, not verified fixes; each owner should confirm.

- `apps/web/src/AppShell.tsx` `rpcFor`: the app RPC cache key is `${chainId}|${url}`. It does not include the
  transport or consent state, so a client made before a privacy setting change may be reused afterwards.
- `apps/web/src/lib/sweep.ts` `readReceipt`: `status 0x1` is treated as included without a canonical-block or
  depth check (#920/#947).
- `apps/web/src/lib/wallet.ts` `pollReceipt`: the first receipt counts as success with no depth or canonical
  check (#886).
- `apps/web/src/lib/payExec.ts`: when the dry run is `unavailable` the send still goes ahead after a status
  message (#951).
- `requestWithFallbackCheck` and `createReconciledClient` in `rpc.ts` have no app caller.

## 6. Reviews

Independent AI-assisted security review (Opus) and bug review (Sonnet), not an audit. No critical or high
findings.

| Severity | Finding | Fix |
|---|---|---|
| Medium | covering marker above the height not checked against the block at its height | marker block read again, mismatch is `marker-contradiction` |
| Medium | one stale read reported `reorged`; wallet could answer "nonce consumed" | two reads needed; wallet treats reorg against an agreeing tx and receipt as an RPC error |
| Medium (bug review) | load-balancer skew made honest confirmed attempts RPC errors | skewed markers dropped |
| Low | cancel not checked before a read and before returning | added |
| Low | `combineAssessments` accepted unknown values and an empty list | `wellFormed` check, empty list refused |
| Info | inclusion object not copied | copied on entry |

## 7. Evidence (final tree)

Commits: `6126d7c4`, `c662def4`, `c0654fae`, `8c1056f4`, `4c0cd47b`, `db113a11`, merge of main `044a8a15`.

| Check | Command | Result |
|---|---|---|
| Unit | `npx vitest run src/finality.test.ts --coverage=false` (chain-adapters) | 59 passed |
| Package | `npm test -w packages/chain-adapters` | 31 files, 634 passed, 22 skipped (anvil tests need `ANVIL_BIN`; a skip is not a pass); coverage 97.53 / 96.69 / 99.11 / 99.03, `finality.ts` 99.38 / 98.64 / 100 / 100 |
| Fuzz | `FINALITY_FUZZ_RUNS=20000 npx vitest run src/finality.fuzz.test.ts --coverage=false` | 6 properties x 20 000 = 120 000 cases, seeds `0x9e1f1a1 + k`, pass |
| Stress | `FINALITY_STRESS_OPS=10000 npx vitest run src/finality.stress.test.ts --coverage=false` | 10 000 assessments, 250 concurrent, 30% cancels, 10% mid-read reorgs; 0 in flight, 0 results after a cancel, heap +9 MB |
| Soak | `FINALITY_SOAK_MS=60000 ...stress...` | 207 rounds, 2 070 000 assessments in 60 s, heap +34 MB, pass |
| Mutation | `node packages/chain-adapters/scripts/finality-mutations.mjs` | 22 of 23 killed; the survivor, "cancel not checked after a read", is equivalent (the next check, every catch path and the pre-return check raise the same cancel, and no request is sent). All sources restored |
| Web | `npx vitest run src/lib/attemptStatus.test.ts src/components/WalletAttempts*.test.tsx --coverage=false` | 61 passed; `tsc --noEmit` clean |
| Affected | `node scripts/agent/affected.mjs --base origin/main --run --checks typecheck,lint,test` | see PR #955 |

Red evidence: before the integration, an implausible head, a block changing mid-read and an unknown chain all
returned `confirmed`.

### Browsers

The dist build of the module was bundled and run in a page with every network request refused. Each target ran
the decision table, a cancel during a read, a lying provider, order-independent combine and 20 000 seeded random
cases (seed `0x9e1f1a1`).

| Target | Result |
|---|---|
| Chromium 158 desktop | pass, 0 network requests |
| Chromium 158 with Pixel 7 emulation | pass (emulation, not a device) |
| Chromium 158 with iPhone 14 emulation | pass (Chromium engine, not WebKit) |
| Firefox | not run: not installed in this environment |
| WebKit / Safari | not run: not installed |
| Google Chrome | not run: not installed |
| Tor Browser | not run: not available |
| Real mobile devices | not run |

None of the targets that were not run is counted as passing.

## 8. Remaining gates

- Check `finalized`/`safe` support on Arbitrum Sepolia and Avalanche Fuji against a node or primary docs.
- Run the browser check on Firefox, WebKit, Chrome, Tor Browser and real phones.
- Pass the cancel signal through to the transport once #886's `withSignal` lands.
- Show `final` versus `accepted` in `WalletAttempts.tsx` (#886) and use the assessment in `payments.ts`.
- Professional audit before any non-testnet use.
