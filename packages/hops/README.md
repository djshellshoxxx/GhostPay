# @ghostpay/hops

Delayed multi-hop forwarding (`HOP-0` off, `HOP-N` delayed-forwarding). **Labelled Weak.** Testnet-only proof of concept (chain ids 31337, 11155111, 84532). Pure logic: no network calls, no chain submission; relayer, chain reads, store and address source are injected interfaces.

## What it does
- `planHops`: plan `k` (1..4) sweeps `S1 -> S2 -> ... -> S(k+1)=D`, full balance each, fresh one-use address per leg from an injected `HopAddressSource`, CSPRNG delay per leg (default 10 min .. 12 h, total cap 7 d), relayer rotation, fee cap (default 500 bps total, 300 bps per leg).
- `previewCost`, `fingerprintReport`: per-leg fee, total vs single sweep, delay range, amount ladder and candidate origin range.
- `reduce`: pure leg state machine; persist-before-sign (`signing` stores nonce + deadline before any signature exists).
- `runHopLeg` / `resumeLeg` / `resumePlan`: fresh quote at due time (shape-checked: fee a bigint >= 0, `feeTo` distinct from owner, destination and the relayer contract; `expiresAtMs` a safe integer; 300 bps per leg; the highest fee signed for each earlier leg, including orders dropped by `revertToDue` that may still land, plus the quote within the plan's `maxTotalFeeBps`), balance read, sign inside `withSecretAt` using `chain-adapters` (`buildSweepTypedData`, `signSweep`, `signPermit`), submit via `RelayerClient`; crash recovery by `nonceUsed`, then (past the order deadline) the source and destination balances (spec 4.4): `confirmed` only when the source is empty and the destination grew, since a snapshot read before signing, by at least the order amount minus the highest fee signed; otherwise `due`.
- `handoffInfo`: pool-exit terminal address; hop delay credited to pool dwell is always 0; post-exit forwarding rejected.
- `labels`: mandatory copy (title, five body points, N1..N9), banned-word grep pattern.
- Stores: `serializePlan`/`parsePlan` (refuses `sig|signature|rawTx|privateKey|secret` keys), memory store, optional sealed store over an abstract `Sealer` (wrap `@ghostpay/secret-box` in the app; not a dependency here).

## Options and defaults
Off by default. `hops` default 2 when enabled (0 with pool-exit; max 2 there). `relayerSelection` default `rotate`. `finalDestination` default `self-derived`. `ackWeak: true` is required (`NOT_ACKED` otherwise). Tokens without ERC-2612 permit: `NO_PERMIT`. `direct` only with 1 hop and is **not implemented** (`DIRECT_UNSUPPORTED`).

## Does NOT protect (verbatim in `labels.LIMITATIONS`)
The payer and any block-explorer user can follow every hop; automated clustering links the chain; amounts are linkable; a small crowd is no anonymity set; the relayer sees every hop; network metadata unchanged; the pattern is a fingerprint; hops before a pool add nothing and hops after a pool exit are pure cost; testnet only. It adds delay and cost, not unlinkability. Test `AT-HOP-NEG-1` demonstrates a forward tracer recovering `D` in 200/200 single-user plans.

## Not verified (UNVERIFIED)
- Anvil e2e (`src/e2e.anvil.test.ts`): the package is exercised against the compiled `GhostPaySweepRelayer` and a mock `PermitToken` on a local anvil (31337) with two local relayer keys and a controllable clock (spec test 3, acceptance 2, and acceptance 5 only with equal-priced relayers; details and the list of checks in `DEVIATIONS.md` item 1). Plan-time preview quotes in the e2e are relayer-agnostic (always relayer `a`); due-time quotes come from the leg's own relayer. Nothing more is claimed: anvil is not mainnet or a public testnet, the token is a mock, the relayers are local test code (not `apps/relayer` or any HTTP relayer), `P -> Router -> S1` is replaced by a mint to `S1` (router step not run), and it proves nothing about unlinkability or anonymity. Unit tests elsewhere still recover signers from the EIP-712 digest with the repo's `chain-adapters` builders.
- Known gap (`DEVIATIONS.md` item 14): crash recovery now reads `nonceUsed` and, past the order deadline, the source and destination balances (spec 4.4), so a leg whose funds moved under an older order reconciles to `confirmed` (balance evidence only, not proof of which order landed). Residual, liveness only: the revert to `due` is 1 s past the contract-inclusive deadline on the wall clock, so under ordinary inclusion latency (not only clock skew) an older order can land after the revert; the re-run is then refused (`AMOUNT_TOO_SMALL`) and the leg stays stuck at `due` with the funds at the next hop address. Pinned by a limitation test; the fix (chain-time grace margin) is an open owner question.
- Real relayer HTTP adapter, `@ghostpay/hygiene` wiring, UI, Tor/proxy (HOP-RLY-3 is an adapter concern), AT-HOP-RLY-1 (relayer-side tests; relayer source untouched).
- Spec's Kappos et al. / Wang et al. claims not re-fetched.

## Test
`npm test` in this directory (vitest + coverage). The anvil e2e needs `forge build` in `packages/contracts` and `anvil` (set `ANVIL_BIN` if it is not on `PATH`); with `REQUIRE_ANVIL=1` (CI) missing prerequisites fail the run, otherwise the e2e skips. See `DEVIATIONS.md`.
