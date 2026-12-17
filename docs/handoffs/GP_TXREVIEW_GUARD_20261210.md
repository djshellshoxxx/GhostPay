# GP-TXREVIEW-GUARD handoff: send-path guard and signing-path review (2026-12-10)

Branch `claude/tx-review-send-guard-20261210` (PR #951). Worker: Claude Code session `01Tj2Yd1isQhzSvvs9EjgW48`.
Source baseline for every line reference below: `origin/main` at `7886e1d22` (merged into the branch on 2026-12-10).

## What the guard proves, and what it does not

`scripts/check-tx-review-guard.mjs` is a **regression tripwire**, not a coverage proof. It is a text check over
comment-stripped `apps/web/src` (tests, e2e and test helpers excluded). It fails when a file that contains a wallet
send/sign primitive (`eth_sendTransaction`, `eth_signTypedData*`, `sendTransaction(`, ...) or an app wrapper
(`sendViaWallet(`, `signTypedDataViaWallet(`, `submitTx(`) is neither allowlisted with a reason nor listed as a known
gap, and when an allowlisted `guarded` file stops importing `txGuard` or calling a guard.

It does **not** prove that every call inside an allowlisted file reaches `assertReviewed`: a file that imports
`txGuard` passes even if one call in it is unguarded. That is why `lib/payExec.ts` is listed as a known gap, not as
guarded. Calls through aliases or new wrappers that the pattern list does not name are missed. It does not cover
non-EVM local-key signers (`signWithStealthKey`, `signTronTx`) or Tron `broadcastHex`. Spec section 5 of
`docs/remote/specs/tx-review.md` still needs a data-flow argument per path; the table below is that review for the
paths the guard reports today.

## Signing-path review (reviewed by reading source at `7886e1d22`)

| Path | Call site | Reached from | Review before the wallet request | Status |
|---|---|---|---|---|
| Direct sweep (self-paid) | `lib/sweep.ts:640` `guardTx`, broadcast `:684` `eth_sendRawTransaction` | Sweep (lean + full) | `guardTx` -> `assertReviewed` on the decoded transaction | Guarded |
| Relayed sweep order and permit | `lib/sweep.ts:204`, `:237` `guardTypedData` | Sweep (lean + full) | `guardTypedData` -> `assertReviewed` | Guarded |
| ERC-20 approve / revoke for Pay | `lib/payExec.ts:224`, `:250` `guardApprove`, then `submitTx` `:228`, `:253` | Pay (lean + full) | `guardApprove` | Guarded |
| Router payment | `lib/payExec.ts:335` `guardRouterPayment`, then `submitTx` `:347` | Pay (lean + full) | `guardRouterPayment` | Guarded |
| **Permit signature for router payment** | `lib/payExec.ts:293` `signTypedDataViaWallet` | Pay (lean + full), permit-capable tokens | Pre-sign permit-state pre-flight and post-sign recovery/static-call checks (`:299`-`:320`); **no `guardTypedData`/`assertReviewed`** | **Gap.** Open PR #885 (C06 wallet authorization) adds `guardPermit` on this path; when it lands, re-run the guard and narrow the payExec entry |
| Policy payment and approval | `features/policy/send.ts:116`, `:139` via `submitTx` | Full app only (`App.tsx` imports `PolicyView`; not in `AppLean`/`AppShell`) | `assertStillReviewed` (`:46`): session, chain, byte-equal tx vs review, router address, calldata decoded against the verified policy deployment and matched to the locally derived payment. Not tx-review, because tx-review cannot decode the policy router (unknown selector would refuse) | Gap vs spec wording; own review exists. Needs either tx-review support for the policy router or a recorded spec deviation |
| Policy withdrawal | `features/policy/withdrawalJournal.ts:54` `sendViaWallet` | Full app only | Attempt journal only (caller-built transaction) | **Gap.** Full-profile only; needs a review gate before beta exposure of policy accounts |
| Stealth registry publish/clear | `features/registry/RegistryView.tsx:225` `sendViaWallet` | AppShell route | Zero-value transaction compared with the reviewed snapshot (`guardSession` `:126`) | Gap vs spec wording; not value-moving |
| Solana broadcast | `features/solana/rpc.ts:48`, `SolanaView.tsx:222` | Full app only | Local stealth-key signature; tx-review is EVM-only | Out of tx-review scope |
| Raw wallet primitives | `lib/wallet.ts` (`sendViaWallet`, `signTypedDataViaWallet`) | All of the above | Callers are the guard points | Allowlisted as primitive |
| Disclosure labels | `components/WalletDisclosure.tsx`, `lib/walletDisclosure.ts` | UI text | Sends nothing | Allowlisted as label-only |

## Recommended next steps (not done here)

1. Land #885's `guardPermit`, then move the permit row to Guarded and narrow `KNOWN_UNGUARDED['apps/web/src/lib/payExec.ts']`
   to the policy-only `submitTx` export (or split the policy path out of `payExec.ts`).
2. Decide for policy accounts (owner): extend tx-review with the policy router ABI, or record the
   `assertStillReviewed` gate as a spec deviation in `packages/tx-review/DEVIATIONS.md`. Gate policy withdrawal before
   any beta exposure.
3. Extend the pattern list when a new wallet wrapper is introduced (the guard self-tests show how).

## Evidence

- `node --test scripts/tests/tx-review-send-guard.test.mjs`: 14 pass, 0 fail (on the branch merged with `7886e1d22`).
- `node scripts/check-tx-review-guard.mjs`: exit 0; reports the six known-gap files above and four allowlisted files.
- Hosted CI on the pre-merge head `78a5cd58`: all checks success/neutral.
