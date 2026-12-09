# Deviations, discrepancies and unverified items (btc-silent-payments)

Status (2026-10-21): **all 28 official BIP-352 test cases pass (28 sending + 29 receiving vectors)**, including the
exact priv_key_tweak values and the exact BIP-340 signatures (aux-randomness variant) for every found output.
See `test-vectors/README.md` for provenance.

## Intentional differences from the BIP text / reference code

| # | BIP-352 / reference | This package | Reason |
|---|---------------------|--------------|--------|
| 1 | Bech32m (BIP-350) permits all-uppercase strings | `decodeSilentPaymentAddress` accepts lowercase only | strict input; QR-uppercase can be lowercased by the caller. Encoding is always lowercase |
| 2 | A version 1-30 address may be longer than v0; the first 66 bytes are read | Implemented. The data part must still be a whole number of bytes with zero padding (BIP-173 conversion rules) | forward compatibility without accepting malformed padding |
| 3 | Reference scanner checks labels only if the wallet lists them | The change label `m = 0` is **always** scanned | BIP-352 "Scanning" says to always check it |
| 4 | Reference label check: `output - P_k` then negated output | Checks `x(P_k + label*G)` against the output set | equivalent (x-only equality covers both parities) and O(labels) per k instead of O(outputs) |
| 5 | P2SH-P2WPKH: reference only checks the shape of the redeem script | Also requires `HASH160(redeem script)` = spent script hash and `scriptSig` length 23 | stricter; always true for confirmed transactions |
| 6 | Transactions spending a SegWit v2+ output "MUST NOT be scanned" (BIP text); the reference code does not implement it | Implemented in `computeTransactionTweak` (returns `null`) | follows the BIP text; covered by own tests, not by an official vector |
| 7 | BIP-32: if a derived key is invalid, continue with the next index | `bip32Child` throws `DERIVATION_FAILED` | fail closed (probability ~2^-127); never silently derive a different path |
| 8 | Witness serialization in vectors | `parseWitness` additionally rejects non-canonical compact sizes and trailing bytes | hostile input hardening |
| 9 | `shared_secrets` / `input_private_key_sum` are only test outputs | Exposed via `buildSenderContext` / `senderEcdhSharedSecret` / `receiverEcdhSharedSecret` | needed to assert the vectors; documented `@security` |
| 10 | BIP-352 does not fix BIP-32 `coin_type` | `mainnet` -> `0'`, `testnet` -> `1'` | BIP-44 convention; seed derivation is optional in the BIP ("wallets MAY use BIP32") and verified against the BIP-32 vectors and `@scure/bip32` |

## Deviations from MULTICHAIN_SPEC / chain-adapters

- **`ChainAdapter` is EVM-shaped.** `packages/chain-adapters/src/adapter.ts` requires `PaymentRequest.router`,
  `feeRecipient`, `build()` and `DetectedPayment.stealthAddress/announcement/...` and takes `ValidatedInvoice =
  Invoice` (numeric EVM `chainId`). A Bitcoin adapter cannot satisfy those structurally. `src/adapter-types.ts`
  copies the contract, keeps all member **names** of `ChainAdapter`, `RecipientAddress`, `FeeCapability`,
  `ScanRange`, `RequestOptions`, `ChainFamily`, `FeeStatus` identical (enforced by `adapter-types.test.ts`, which
  parses the TypeScript source of the real file) and defines `BitcoinPaymentRequest`, `BitcoinInvoice`,
  `DetectedBitcoinPayment`. **Follow-up for chain-adapters:** make `PaymentRequest`/`DetectedPayment`/invoice
  discriminated unions on `family`, or make `ChainAdapter` generic as `ChainAdapterShape` here.
- `SecretScalar` / `CompressedPoint` are this package's own branded types (brands are module-private `unique symbol`s,
  so they are not assignable to core-crypto's). Converting at the boundary is a follow-up when the packages are wired.
- `ViewCapability` gains an optional `labels` array (Bitcoin only).
- **Fee capability "none"** (MULTICHAIN_SPEC section 4) is expressed as `not_enforceable` on every line of the
  shared `FeeStatus` vocabulary (there is no literal `none`). `buildPaymentRequest` always returns `feeAmount = 0n`
  and `grossAmount = netAmount`. A voluntary tip output is not implemented.
- `scan` heights are `bigint` in `ScanRange` and must fit in uint32.

## BlindBit oracle and Frigate: what is verified and what is not

Primary sources, all retrieved 2026-10-21:

- `https://raw.githubusercontent.com/setavenger/BlindBit-Oracle/master/README.md` ("Available HTTP Endpoints", "Client Discovery")
- `https://raw.githubusercontent.com/setavenger/BlindBit-Oracle/master/internal/server/README.md` (HTTP API specification)
- `https://raw.githubusercontent.com/sparrowwallet/frigate/master/README.md`
- `https://raw.githubusercontent.com/silent-payments/BIP0352-index-server-specification/main/README.md`

BlindBit-Oracle (v2 docs; v1 endpoints are declared incompatible):

- **Verified, implemented:** `GET /info` (the only HTTP route still **supported**; JSON `network`, `height`,
  `tweaks_only`, `tweaks_full_basic`, `tweaks_full_with_dust_filter`, `tweaks_cut_through_with_dust_filter`;
  `getTipHeight` and `getInfo`), `GET /tweaks/:blockheight` (`{block_identifier:{block_hash,block_height}, index:[33-byte hex]}`),
  `GET /utxos/:blockheight` (`{block_identifier, index:[{txid,vout,pubkey,amount}]}`).
- **Verified, deliberately not implemented:** `GET /spent-outputs/:h`, `GET /compute-index/:h`, `GET /full-block/:h`
  (all marked **deprecated**; the README says new clients should use the gRPC `OracleService`: `GetInfo`,
  `StreamComputeIndex`, `StreamBlockScanDataShort`, `GetFullBlock`, protobufs in `blindbit-lib`). `/tweaks` and `/utxos`
  are deprecated too; expect all block-data HTTP routes to disappear. **Update 2026-11-16:** optional binary unary gRPC-Web support now exists in `scan/blindbitGrpc.ts`; live proxy/oracle qualification and streaming optimizations remain pending.
- The v1 `/filter` endpoints are not documented for v2: not implemented, nothing guessed.
- **Not specified by the docs (unverified):** whether `/utxos` omits already-spent outputs, dust filtering semantics per
  storage flag (the docs only say `tweaks_full_basic` = "no dust"), and txid byte order in `/utxos`. The only byte-order
  statement is for `spent_outpoints` of the deprecated full-block route ("reversed"). The client treats `txid` as
  display-order hex: **unverified**. `getInfo` does not enforce that `network` matches the wallet network (the set of
  network strings is undocumented); callers should compare it themselves.
- The client was **never run against a real oracle**; tests use an injected fake `fetch`.

Frigate (Sparrow) / Electrum Silent Payments protocol:

- Frigate is an Electrum server doing **server-side** scanning with **ephemeral client keys**
  (`blockchain.silentpayments.subscribe`, per the Frigate README pacing section and the index-server spec table:
  `subscribe`, `unsubscribe`). The spec signature is `subscribe(scan_private_key, spend_public_key, start)`.
  The Frigate README does not document the wire format beyond that, and the spec's notification payload was not read to
  the level needed for an implementation.
- **Not implemented, by design:** this protocol sends the **scan private key** to the server. That contradicts this
  package's invariant that key material never reaches a transport (tested). A hosted scanner is a separate trust
  decision (and, per MULTICHAIN_SPEC, hosted scanning is out of scope). Nothing here is claimed about Frigate behaviour.

- Light-client privacy: the oracle operator sees which block heights are scanned (and the client IP). It never
  receives key material, which the tests assert (`blindbit.test.ts`, `scanner.test.ts`, `adapter.test.ts`).
  `TweakSource` is the generic seam for an own-node or other index.

## Spending (BIP-352 spend path)

- Per input: `d = b_spend + tweak`, negated if `d*G` has odd y (`spendPrivateKey`); the tweak from the scanner already
  includes the label tweak, so labeled outputs and change (m = 0) spend the same way. The key is used **without** a BIP-341
  taproot tweak (the silent-payment output key is final), so `@scure/btc-signer`'s own `tapInternalKey` signing path is
  NOT used: the key-path BIP-341 sighash (`preimageWitnessV1`, SIGHASH_DEFAULT) is signed with noble BIP-340 and set as
  `tapKeySig`; the signer finalizes and extracts.
- Self-check before returning: independent noble `schnorr.verify` of every input against the output key (also exported as
  `verifyKeyPathSpend`), and exact vsize == estimate. The wallet key is checked against the claimed output key first.
- Verification evidence: all official BIP-352 receiving vectors that have outputs are swept in `spend-vectors.test.ts`
  (labels included) and verify; `spend.test.ts` covers both parities, multi-tx multi-label sweeps, fee math, change
  (regular address and derived silent-payment change, re-scanned and re-spent), silent-payment destinations, dust and
  error paths. **Not verified:** acceptance by Bitcoin Core (`testmempoolaccept`) or any network; no signet broadcast.
- Fee policy: `fee = ceil(feerate * vsize)`; change below the dust limit (default 546) is folded into the fee; a leftover
  larger than that without a change address is refused instead of burned.
- **Wallet policy (2026-11-11, spec 11 sections 1 and 3).** Deliberate behaviour changes in `spend.ts`:
  - Fee guard: `previewSweep` and `buildSpendTransaction` (both signer paths) now refuse `FEE_TOO_HIGH` whenever
    `fee > 50%` of the inputs, unless the caller passes `forceHighFee: true`; exactly 50% is allowed. Before, a fee above
    half was only refused once it also exceeded 10 000 sats, with no override. The spec names no absolute floor, so the
    10 000 sat conjunct is gone; `MAX_FEE_RATE_SAT_PER_VB` (10 000 sat/vB) stays a hard cap that `forceHighFee` does not
    lift, and a fee that leaves nothing to send is still `INSUFFICIENT_FUNDS`. The old pinned test in
    `audit-fixes.test.ts` (B6) now asserts the spec rule and the override; the boundaries live in `spend-policy.test.ts`.
    This guard already applies to the web sweep (`apps/web/src/features/btc/sweep.ts` calls `previewSweep` and
    `buildSpendTransactionWithSigner` without `forceHighFee`), so an output whose sweep fee would exceed half its value
    is refused in the UI with `btc.error.feeTooHigh` and no override until the web wires one.
  - Dust: `DUST_LIMIT_SATS` (546, the consensus-style floor) is the default output dust limit and now the hard minimum: a
    caller `dustLimitSats` below it is raised to it (before, `0n` was accepted and could create sub-546 outputs);
    negative values are still `INVALID_INPUT`. The spec's wallet threshold, `DEFAULT_WALLET_DUST_SATS` (1000), applies to
    which **detected** outputs a sweep spends (`selectOutputsForSweep` leaves them out unless `includeDust` or a lower
    `walletDustSats`), not to what `buildSpendTransaction` creates: the spec row says the scanner reports every match and
    the wallet hides, and the leftover boundary pinned in `audit-fixes.test.ts` B3 keeps the 546 default for outputs.
  - `policy.ts` (pure, nothing persisted): `DestinationHistory` is a bounded (`MAX_DESTINATION_HISTORY_ENTRIES` = 1024,
    oldest evicted), JSON-serializable list of normalized addresses and counts only; `parseDestinationHistory` rejects
    anything else (exact key sets, non-normalized or non-ASCII strings, non-positive or unsafe counts, duplicates, over
    the cap). `checkDestinationReuse` separates `ADDRESS_REUSED` (regular address: on-chain linkable) from
    `SILENT_PAYMENT_REPEATED` (fresh output key each time; informational). `groupOutputsByLabel` and
    `selectOutputsForSweep` keep unlabeled (`null`), change (`0`) and each label apart; spending several labels in one
    transaction is refused with `SpendPolicyError` (`policy: 'LABEL_MIX'`, a `SilentPaymentError` with code
    `INVALID_INPUT` since `errors.ts` was not extended) unless `force` is set. The caller still picks the outputs:
    `buildSpendTransaction` spends whatever it is given, so the policy only holds when the selection goes through
    `selectOutputsForSweep`. The web view does not yet use `policy.ts` (reuse warning, label selection, wallet dust);
    only the fee guard and the 546 floor reach it through `spend.ts`.

## Security statements

- JavaScript gives **no constant-time guarantee**: bigint arithmetic and noble point multiplication branch on secret
  data. Zeroization (`zeroize`) is best-effort: engines copy buffers and bigints are immutable and unwipeable.
  Run signing-related code on trusted devices only.
- Secrets use the redacting `SecretScalar` wrapper (a small copy of the core-crypto pattern). Errors use fixed
  messages and never embed keys, addresses or URIs.
- Keys come from rejection sampling in [1, n-1]; zero, out-of-range, off-curve, infinity points and zero tweaks are
  rejected everywhere.

## Out of scope / follow-ups

- **Hardware signers: interface and software reference only (2026-10-25, spec 11).** `SilentPaymentSigner` +
  `buildSpendTransactionWithSigner` keep `b_spend` out of the host; `SoftwareSilentPaymentSigner` enforces the checks a
  device must (input key = `b_spend + tweak` for the claimed key and amount, SIGHASH_DEFAULT only, no foreign inputs,
  silent-payment outputs re-derived from its own keys, outputs it cannot display refused, any undeclared output whose script
  type is not pkh, sh, wpkh, wsh or tr (e.g. anyone-can-spend P2A) refused with `SIGNER_REFUSED` before the prompt and any
  signature, confirmation required).
  **Not implemented:** any real device driver or vendor protocol; no device has been tested. The host cannot verify an
  ECDH share by itself (no BIP-374 DLEQ proof): a faulty signer that returns a wrong share AND skips its own
  re-derivation at signing would pay unfindable outputs. An output whose silent-payment nature is not declared is shown
  as its raw `bc1p`/`tb1p` address. Change to the wallet's own label-0 address is displayed, not proven to be own change
  (that would need the scan key on the device). The web view uses the software signer.
- Spending covers P2TR key-path spends of detected silent-payment outputs only. Not implemented: coin selection (the
  caller picks the outputs; all are swept), SIGHASH types other than DEFAULT, multi-party/PSBT combining of foreign
  inputs, Taproot script-path spends, regtest (`bcrt`) addresses (`@scure/btc-signer` ships mainnet and testnet `tb`
  parameters only; `testnet` here means `tb`/`tsp`), fee estimation from a node/mempool (the caller supplies the
  feerate; capped at 10 000 sat/vB), output shuffling (destinations then change, in order), anti-fee-sniping locktime.
- Streaming gRPC BlindBit optimizations and live proxy qualification; `/filter` support; own-node (`bitcoind`) `TweakSource`; Web Worker scanning.
- **Header chain (2026-10-25, spec 12).** `HeaderChain` mirrors Core `GetNextWorkRequired` /
  `ContextualCheckBlockHeader` for mainnet, testnet4 (BIP-94), signet and regtest: linkage, PoW vs own nBits and
  powLimit, exact required nBits (retarget + 4x clamp, testnet min-difficulty walk-back, BIP-94 first-block bits and
  timewarp), MTP-11, +2 h future limit, BIP-34/66/65 versions; most cumulative work wins (strictly more). Evidence:
  Core `pow_tests.cpp` retarget vectors and real mainnet headers 0-2, plus mined regtest-style chains. **Not covered:**
  block contents beyond what `verifyBlockTransactions` binds, signet block signatures, Core checkpoints/assumevalid,
  anything below the caller's pinned checkpoint (which must sit on a 2016-block boundary), withheld heavier chains
  (ask several sources), and cheap test-network PoW. This is header-chain validation with most-work selection, **not
  SPV and not full validation**.
- **Deep forks (2026-11-04, review H1).** `syncHeaderChain` used to download at most `maxHeaders` above the (doubling,
  so up to ~2x overshooting) fork probe and `connect` that prefix once: a heavier fork whose deciding headers lay past
  that window was never adopted and looked like a lighter one. Now, once a probe misses, the competing branch is
  streamed in `batchSize` chunks into a `HeaderBranch` (compact validation context; the first invalid header stops it)
  and adopted as soon as its cumulative work is strictly greater; it is reported as not adopted only after it was
  compared up to the source tip. The fork budget bounds what would be replaced (`chain.tipHeight - probe point`,
  `maxForkHeaders`, default `DEFAULT_FORK_HEADERS` = 10 080, cap 100 000), not the distance to the source tip, so a
  shallow reorg is followed however far ahead the source is; a deeper one, or a branch that has not won `maxHeaders`
  past the active tip while the source claims more, fails with `FORK_TOO_DEEP` ("could not be evaluated") and changes
  nothing. Extending the active chain connects each downloaded chunk before requesting the next.
  Re-review (2026-11-04): an extension chunk must build on the current tip (else `INVALID_HEADER`; before, a source
  that answered the probe correctly could serve a branch from below the tip and reorg unreported, past the budget);
  after the doubling probe a binary search finds the exact fork point, so the budget counts the real depth; a branch
  that has not overtaken within `maxHeaders` past the tip while the source claims more is the new `FORK_UNRESOLVED`
  (not `FORK_TOO_DEEP`); at an invalid header a `HeaderBranch`'s validated prefix can still be adopted when it already
  has more work, and the sync then reports the error as a `PartialAdoptError` (carrying the `ConnectResult`;
  `syncHeaderChainFromSources` passes it on as `adopted`). After an extension chunk is connected, a second check
  (adopted whole, no reorg) is belt-and-braces: a chunk that builds on the tip always has more work and no active
  prefix, so it cannot trip; the tip check before connecting is the guard that matters (pinned by a test with a longer
  off-tip chunk that `connect` would otherwise adopt as a reorg).
- **HeaderChain memory (2026-11-04).** Active headers were kept as parsed objects with hex strings (built with `+=`,
  so ropes of tiny strings) and a hash map: ~2 040 bytes per header measured. They are now 80 raw + 32 hash bytes in
  growable typed arrays with cumulative work every 2016 headers (no hash map; a parent is found by scanning back from
  the tip), measured 147-196 bytes per header (`scripts/bench-headerchain-memory.mjs`, guarded by
  `headerchain.memory.test.ts`). `headersHex()` gives all headers as one flat string for storage.
- **Header chain persistence and the web view (2026-11-04).** `HeaderChain.fromJSON` now requires the caller's pinned
  `checkpoint` (`INVALID_INPUT` without it) and refuses (`INVALID_HEADER`) stored data whose checkpoint (height, hash, header, previous headers)
  differs, so stored data can never choose its own anchor; before this, `fromJSON` adopted whatever checkpoint the JSON
  named. `fromJSON` also re-validates in batches of `MAX_BATCH`, so chains longer than 100 000 headers (signet,
  testnet4) reload; before, they failed with `INVALID_INPUT`. The web view (`apps/web/src/features/btc/headers.ts`)
  anchors `HeaderChain` at each test network's pinned **genesis** header (no later checkpoint is pinned), syncs it with
  `syncHeaderChainFromSources`, stores it through a `ScanStateStore`-shaped seam (plus a work-guarded save and a
  delete), and scans through
  `HeaderAnchoredTweakSource`. `ScanState` itself is still not persisted by the view (see below).
- **Witness binding (2026-10-25).** `parseRawTransaction` (txid/wtxid, strict BIP-144) and `verifyWitnessCommitment`
  (Core `CheckWitnessMalleation`: last matching commitment output, 32-byte reserved value, no witness without a
  commitment). Prevout scripts/amounts remain unbound (earlier blocks); a lying server can hide, not forge, payments.
- **Scan state (2026-10-25).** `ScanState` (birth height, last height/hash, 100-block reorg window, matches with
  `confirmed`/`pending`), `reconcileScanState`, `resumeScan` (progress after every block), strict JSON. It holds no
  secret but is private; `ScanStateStore` implementations must encrypt at rest. **Not implemented in this package:**
  an encrypted store (the web view provides one).
- **Local spent tracking, source disagreement and sampled cross-check (2026-11-11, spec 12).**
  - `TweakSource.getSpends?(height)` (optional) returns every outpoint the block's transactions consume (coinbase
    excluded, at most `MAX_SPENDS_PER_BLOCK` = 100 000, each txid/vout/spentBy validated). `scanBlocks` asks for it only
    when the caller passes `onSpend`, once per block after its outputs, and requires the same block hash (else
    `REORG_DETECTED`). Spends are matched locally against `watchOutpoints` (e.g. persisted matches) and the outpoints
    found earlier in the same call; the source receives only the height (privacy contract extended to `getSpends`).
    `ScanStateMatch.spent` records where a match was spent; `recordScannedBlock` takes the block's spend events;
    `reconcileScanState` clears spends above the rollback point (the output counts as unspent again until a rescan
    finds the spend); `resumeScan` watches the unspent persisted matches. A wallet therefore learns confirmed spends
    without asking a server per outpoint. **Limits:** mempool (unconfirmed) spends are unknown; a source that omits a
    spend hides it (the sampled cross-check below catches omitted tweaks and outputs, not omitted spends); the Esplora
    `/outspend` query remains available to callers that accept the disclosure.
  - `syncHeaderChainFromSources` reports a `SourceAgreement` per successful source (`tipHeight`, `behindBy`,
    `behind` past `maxBehind` = 6 by default, `lighter`, `conflicting` when a header it served is off the adopted
    chain) and `sourcesDisagree`; `requireAgreement: true` fails closed with `SourceDisagreementError` (code
    `REORG_DETECTED`, carrying the per-source results) after every source was synced. Withholding cannot be proven,
    only disagreement: a lagging, partitioned or lying source look the same, and a single source cannot be checked.
  - `crossCheckSample: { rate, random }` extends `crossCheck` to blocks without matches: each is checked (same hash,
    same tweak multiset, same output multiset) with probability `rate`; the caller injects `random` (the library draws
    no randomness). Rate 0 is the previous behaviour; rate 1 checks every block. The second source learns the sampled
    heights too, which also hides from it which heights hold payments.
- Voluntary tip output; hosted scanning service (mode C: absent, would need an ADR).
- Dependencies: `@scure/base@1.2.6`, devDependency `@scure/bip32@1.7.0` and (2026-10-21) `@scure/btc-signer@2.4.1`
  (exact; its dependencies are `@noble/curves` 2.4.0 and `@noble/hashes` 2.4.0, identical to this package's pins and
  hoisted as one copy; it nests its own `@scure/base` 2.4.0 and `micro-packed` 0.11.1, so two `@scure/base` majors exist
  in the tree and are not interchangeable at runtime boundaries, which this package keeps separate). Lockfile updated.
- The Bitshala `silent-pay` differential reference (MULTICHAIN_SPEC 3.4) was **not** used (not installed); the
  differential coverage here is the official vectors plus `@scure/bip32` for BIP-32 paths.

### gRPC-Web implementation boundary — 2026-11-16

The new optional `BlindBitGrpcClient` reuses pinned MIT upstream schemas and `@bufbuild/protobuf` 2.17.0. It supports full-data unary calls through an explicitly provided HTTPS gRPC-Web proxy. It does not deploy a proxy, enable a UI mode, claim header/SPV authenticity from same-oracle agreement, or implement `getSpends` from the eligible-transaction subset. Binary frame/protobuf/status/identity validation, resource limits and abort/deadline behavior have local tests. Real proxy/CORS/oracle/regtest, restart/reorg and external wallet acceptance remain separate gates. License notices and reproducible generation instructions are retained under `proto/blindbit/`.

### Sweep and spend destinations are allow-listed — 2026-12-03

Regular destinations (and change) must decode to `pkh`, `sh`, `wpkh`, `wsh` or `tr`. Any other output type fails closed with
`INVALID_ADDRESS`. Pay-to-Anchor (`tb1pfees9rn5nz`, `bc1pfeessrawgf`) is anyone-can-spend, so paying it would give the whole
balance to the first miner or bot that sees the transaction. This also covers output types added to the signing library later.
`SoftwareSilentPaymentSigner.signSpend` applies the same `SPENDABLE_DESTINATION_TYPES` allow-list to every non-silent-payment
output and refuses with `SIGNER_REFUSED` before the confirm prompt and before any signature.
