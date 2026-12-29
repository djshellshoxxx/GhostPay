# Activity history presentation layer (dormant)

Pure TypeScript that turns records GhostPay already keeps into one list of activity rows, with filter, sort and search. It is a presentation layer only: it never decides whether a payment settled or is final, and it adds no new source of truth.

Status: dormant. Nothing imports this folder yet. Testnet-only, like the rest of the client.

## Purpose

- One row shape (`ActivityRow`, `types.ts`) for incoming payments (`ReconciliationRecord`) and outgoing wallet requests (`WalletAttempt` plus an optional `AttemptResolution`).
- Exact money display from bigint minor units, with an explicit lossy flag on the short form (`format.ts`).
- Deterministic filter, sort and search (`query.ts`).
- Account isolation for late asynchronous results (`scope.ts`).

## Non-goals

- No wiring: no React, no routes, no controls, no strings in the i18n catalog.
- No storage: it reads nothing from and writes nothing to localStorage, IndexedDB, the vault or the journal.
- No network, timers, `Date.now` or any other clock read. Time is data on the row.
- No new state machine and no new facts. `ActivityStatus` is a read-only mapping (below).
- No fiat conversion, no price lookup, no CSV or export (a separate lane owns that).
- No new dependencies. It uses `@ghostpay/chain-adapters` (existing token and chain registry), `@ghostpay/address-safety` through `displayText.ts`, and `format.ts` in the parent folder.

## Files

| File | Role |
|---|---|
| `types.ts` | Row, amount, fee, time, status and scope types; closed code lists; `MAX_ACTIVITY_ROWS` |
| `status.ts` | Documented source-state to `ActivityStatus` tables; the only `finalized` producer |
| `assets.ts` | Asset lookup over the existing registry; unknown assets resolve to nothing |
| `format.ts` | Exact and compact amounts, symbol sanitising, masked display, clock-labelled time text |
| `map.ts` | `rowFromReconciliationRecord`, `rowFromWalletAttempt`, `createMapContext`, `partitionMapResults` |
| `query.ts` | `applyActivityQuery`, `compareActivityRows` |
| `shape.ts` | `isActivityRow`: runtime shape guard for rows arriving in a snapshot |
| `scope.ts` | `parseScope`, `scopeKey`, `assertSameScope`, `acceptSnapshot`, `switchScope` |
| `*.test.ts` | Unit tests; `activity.fuzz.nocov.test.ts` and `activity.stress.nocov.test.ts` run through `vitest.nocov.config.ts` |
| `MUTATIONS.md` | Mutation checks and outcomes |

## Sources and what they record

| Source | Recorded | Not recorded (so never shown as known) |
|---|---|---|
| `ReconciliationRecord` (`@ghostpay/ux-vault/portable`) | chain, tx hash, asset, amount in minor units, log index, block time when present (absent on legacy records), local `recordedAt`, invoice digest, scan evidence | fee (the receiver pays none: `not-applicable`) |
| `WalletAttempt` (`lib/duplicateAttemptJournal.ts`) | chain, account, kind, call digest, hash, nonce, local `createdAt`, status | amount, fee, recipient, block time, asset |

Consequences, all tested:

- An outgoing row has `amount: { kind: 'unknown' }` and `fee: { kind: 'not-recorded' }`. The call digest is a hash of the whole call: it is never decoded into an amount and never used as an invoice reference.
- An outgoing row's only time is the local `createdAt` (`kind: 'recorded'`). Privacy mode is `unknown`.
- An incoming row comes from a router scan of stealth announcements (`evidenceSource` is validated), so its privacy mode is `stealth`.
- An asset the registry does not list becomes `unknown-asset`: raw base units, no symbol, no decimals.

## Validation

The mappers accept a record only if the source's own validator would: `validateReconciliationRecord` (ux-vault) for incoming records and the journal's `validAttempt` for attempts. That means case-strict lower-case hex (a `0X` prefix or upper-case digit is not a transaction reference), a plain object (or null prototype) with no unknown keys, `verified-at-scan` only with a `verified-router-scan` source and `pending-at-scan` only with a `router-scan-candidate` source, `lateAcceptedAt` only with an invoice digest, a block time and a verified source, and an `id` equal to the identity recomputed from the evidence fields. A record that fails is returned as a rejection with a fixed field name (`unsupported-fields` for an unknown key), counted by `partitionMapResults`, never dropped silently.

## Status mapping

`ActivityStatus` is one of `submitted | pending | observed | unverified | confirmed | finalized | failed | unknown | needs-reconciliation`. It is a thin mapping over vocabularies that already exist (`TransactionPhase`, `AttemptResolution`, `ReconciliationRecord.evidenceStatus`, `WalletAttempt.status`). It is not an approved lifecycle and it adds no transitions. The `ux-export` `LedgerStatus` vocabulary is not mapped here: `apps/web` does not depend on that package.

Each table in `status.ts` is typed `Record<SourceUnion, ...>` against the real source type, so a state added upstream fails typecheck until it is mapped on purpose. The tables below mirror `STATUS_MAPPING_ROWS` (checked by `readme.test.ts`).

| Source | Source fact | Status | Why |
|---|---|---|---|
| reconciliation-evidence | `verified-at-scan` | `observed` | Router-verified when scanned; a historical observation, not current payment proof. |
| reconciliation-evidence | `pending-at-scan` | `pending` | Transfer evidence has not yet reached the required confirmations. |
| reconciliation-evidence | `unverified-at-scan` | `unverified` | Seen by a scan but not verified; the verification field carries the caveat. |
| reconciliation-evidence | `invalidated-after-reorg` | `needs-reconciliation` | A reorg replaced the block; the earlier evidence must be re-verified. |
| attempt-resolution | `no-hash` | `unknown` | The wallet never returned a hash; nothing is known about the request. |
| attempt-resolution | `not-found` | `unknown` | Not found on the RPC is not proof that nothing was broadcast. |
| attempt-resolution | `pending` | `pending` | The transaction is visible and the account nonce is not yet consumed. |
| attempt-resolution | `confirmed` | `confirmed` | Canonical receipt with status 1; a depth is not verified finality. |
| attempt-resolution | `reverted` | `failed` | Canonical receipt with status 0. |
| attempt-resolution | `mismatch` | `needs-reconciliation` | The RPC transaction differs from the recorded call. |
| attempt-resolution | `replaced` | `needs-reconciliation` | A linked replacement took the nonce; the user must confirm which settled. |
| attempt-resolution | `nonce-consumed` | `needs-reconciliation` | The account nonce moved past this attempt without a known replacement. |
| attempt-resolution | `rpc-error` | `unknown` | The RPC answer was unusable; nothing was learned. |
| wallet-attempt | `unknown` | `unknown` | A wallet request was made and no hash came back. |
| wallet-attempt | `submitted` | `submitted` | The wallet returned a hash; nothing has been observed on a chain. |
| transaction-phase | `prepared` | none (not an activity row) | Nothing sent; not an activity row. |
| transaction-phase | `awaiting-authorization` | none (not an activity row) | Nothing sent; not an activity row. |
| transaction-phase | `signed` | none (not an activity row) | Signed but not broadcast; not an activity row. |
| transaction-phase | `broadcast-attempted` | `submitted` | A broadcast was attempted; nothing observed yet. |
| transaction-phase | `broadcast-unknown` | `unknown` | The broadcast outcome is unknown; not failed and not unpaid. |
| transaction-phase | `pending-confirmation` | `pending` | Broadcast and awaiting confirmation. |
| transaction-phase | `confirmed` | `confirmed` | Observed in a canonical block. |
| transaction-phase | `failed` | `failed` | The transaction failed on chain. |
| transaction-phase | `replaced` | `needs-reconciliation` | Another transaction replaced this one. |
| transaction-phase | `reorganized` | `needs-reconciliation` | A reorg changed the chain after observation. |
| transaction-phase | `unsupported` | none (not an activity row) | The flow is unsupported; not an activity row. |
| transaction-phase | `verification-incomplete` | `unknown` | The reference could not be verified; nothing established. |

Rules on top of the tables (all in `status.ts` and `map.ts`, all tested):

- `finalized` is produced only by `promoteFinalized`, from an explicit verified-finality input: `createMapContext({ verifiedFinalTx })`, a `Set` of `finalityKey(chainId, txHash)`. No current source carries such a fact, so no current source yields `finalized`. The input lifts only a `confirmed` outgoing row (not reorged) or a `verified-at-scan`, non-imported incoming row from a verified scan. `createMapContext` copies it once, with the intrinsic `Set` iterator (strings only, at most 200,000 keys): a Proxy, a subclass whose `has` lies or throws, or a later change to the caller's set cannot change what is finalized, and anything unreadable finalizes nothing. Anything that is not a `Set` is ignored.
- A `pending` or `not-found` resolution with `reorged: true` is `needs-reconciliation`: a receipt was seen in a block that is no longer canonical.
- A resolution that is malformed, or contradicts the record (any state but `no-hash` for a hashless attempt, `no-hash` for a hashed one), is not used: the row is `unknown`. A hashed attempt with no resolution at all is `submitted`.
- `submitted` is never shown as paid, confirmed or finalized. `unknown` is never failed and never unpaid.
- `observed` is not payment proof, and `unverified` is weaker still (a scan saw it but did not verify it). UIs must show `verification` (`verified-at-scan`, `pending-at-scan`, `unverified-at-scan`, `invalidated-after-reorg`) next to it.

## Time

`ActivityTime.kind` names the clock: `block` (chain header, unix seconds), `recorded` (this device's clock when the record was written, milliseconds) or `unknown`. They are never merged. A legacy record with no block time falls back to `recorded`, labelled as such. A record whose block time the source stored but a `Date` cannot hold (over 8.64e12 seconds) is `unknown`: the device clock is never shown in its place. Sorting is exact to the millisecond. A date range takes integer unix seconds (a fraction is refused as `invalid-date-range`, not rounded) and places a row by its whole second; `dateClock: 'block' | 'recorded'` restricts a range to one clock. Time text is deterministic UTC (`YYYY-MM-DD HH:mm:ss UTC`) unless a locale is passed; only then is `Intl` used.

## Money

Bigint end to end. `formatExactUnits` always yields the full-precision string. `formatCompactUnits` truncates toward zero (never rounds up), shows `<0.000001` below one millionth, and uses `d.dddddde+N` above 12 whole digits; `isLossy` says when it differs from the exact value. The masked display (`{ masked: true }`) holds no digit, symbol or length of the amount. Symbols pass through `safeText` and are capped; hostile characters become visible code-point markers.

## Query

`applyActivityQuery(rows, query, options)` is pure. Order: time to the millisecond (known before unknown, newest first by default), chain id, tx hash, ordinal, id, then the whole content of the row (key-sorted, bigint-safe), a strict total order that does not depend on input order. A row is counted in `excludedUnknownTime`, `excludedUnknownAsset` or `excludedOtherClock` only when that one limitation alone keeps it out (it passed every other filter, the range included), so each count is how many more rows the user would see without that limitation. An unknown status, direction, privacy mode, asset or chain id in a filter is a malformed query (`invalid-query`), not an empty history. Search matches a transaction hash or invoice digest as a case-insensitive substring of the hex with an optional `0x`; nothing else is searched, there are no wildcards and no regular expressions, and text over 130 characters is refused. Results are capped at 20,000 rows with `truncated` and `truncatedCount`. An invalid query returns no rows and an `issue`, never "no matches". `emptyKind` separates `empty-history` from `no-matches`.

## Scope

`parseScope` builds a normalised key from the seller key id, wallet account (lowercased) and chain set. Mappers reject a record outside the scope (`out-of-scope`). `acceptSnapshot(current, incoming)` accepts only the same scope with a strictly newer generation, a row count within the bound, and rows that are well-formed (`isActivityRow`) and carry that scope key. What it returns is its own deep, frozen copy (`structuredClone`): a producer that keeps its array or row objects, a getter that answers differently the second time, or a Proxy cannot change what was checked, and rows with accessors or functions are rejected; `switchScope` starts another scope at a newer generation, so every result issued before a switch is stale afterwards, including after switching back. Generations come from one counter the caller owns. The scope key holds public identifiers: keep it in memory, out of logs and out of storage.

## Wiring (not done here)

Nothing consumes this folder. The existing history components (`components/ReconciliationLedger.tsx`, `components/WalletAttempts.tsx`, `components/TransactionStatusLine.tsx`, `components/ReceiptPanel.tsx`, `views/Scan.tsx`, `views/Pay.tsx`) and the record stores (`lib/reconciliationLedger.ts`, `lib/reconciliationVault.ts`) were left untouched on purpose. Before wiring any of them, check `docs/ai/ACTIVE_WORK.md` and `docs/beta/dispositions/` for current owners, and run the consumer's tests against current main.

## Notes for consumers

- Rows hold `bigint` values and are not JSON-serialisable as they are. Convert before storing or posting them (and do not store them: they are a view).
- English strings in `format.ts` are fallbacks. A localised UI should switch on `kind`, `clock` and `isLossy` and use its own catalog.
- `partitionMapResults` returns the rejected sources with a reason. Show their count: a source that fails validation is not shown as a row, and the source record itself is never altered or removed here.

## Checks

From `apps/web`: `npx vitest run src/lib/activity --coverage=false`, `npx vitest run --config vitest.nocov.config.ts src/lib/activity`, `npm run typecheck`, `npm run lint`.
