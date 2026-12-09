# Evidence Bundle: FABLE-P5 (`FABLE-INV-05` / `INV-C03`)

- **Priority:** 5 (Outcome resolution accuracy / replacement visibility)
- **Risk class:** Model vs production disagreement on pending replacement transactions
- **Base SHA:** `b40f2eca49318539a3c118d5a5bc797d7bd08f25` (`origin/main`)
- **Active owner:** PR `#908` (`feat/c07-durable-payment-attempts`, `eae5cbe2`)
- **Source lines:**
  - `apps/web/src/lib/attemptStatus.ts:126-175` (`resolveReplacements`, `resolveSubmitted`, line 166 early return)

## Approved Requirement
When a payer submits a speed-up or cancel replacement transaction and links its verified hash to a recorded attempt (`linkReplacement`), outcome resolution must truthfully surface pending/confirmed/reverted replacement state (`ESSENTIAL_FEATURE_MATRIX.md` P0-JRNL, `SECURITY_FINDINGS.md` REV-L4).

## Minimized Counterexample
1. Attempt recorded with `hash = HASH_ORIG`, `nonce = 7`, and verified linked replacement `HASH_REPL` (`addReplacement`).
2. User's RPC still serves `HASH_ORIG` in mempool (`blockNumber: null, blockHash: null`) AND serves `HASH_REPL` in mempool (`blockNumber: null, blockHash: null`) with `eth_getTransactionCount(account, 'latest') === 7` (`<= nonce`).
3. `resolveAttempt(rpc, attempt)` hits `attemptStatus.ts:166`: `if (await accountNonce(rpc, attempt.account) <= BigInt(nonce)) return { state: 'pending', reorged, nonce };` — returning early *before* `resolveReplacements` at line 169!
4. Only after `HASH_ORIG` disappears from mempool (or `accountNonce > 7`) does `resolveAttempt` reach line 169 and report `{ state: 'replaced', hash: HASH_REPL, kind: 'different-call', outcome: { state: 'pending' } }`.

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C03"
```

## Expected vs Actual
- **Model / UX expectation:** When a linked replacement is pending (or mined while a stale node still returns the original tx), callers should not silently ignore `attempt.replacements` solely because `accountNonce <= nonce`.
- **Actual (`origin/main` `b40f2eca`):** Returns `{ state: 'pending', reorged: false, nonce: 7 }`, masking the pending cancel/speed-up replacement until the original tx drops from the node's mempool or confirms/reverts.

## Specific Questions for Fable
1. Should `resolveSubmitted` consult `resolveReplacements` before returning `{ state: 'pending' }` when `(attempt.replacements?.length ?? 0) > 0`, or is reporting `{ state: 'pending' }` intentional while both original and replacement compete in the mempool (since either could still mine)?
2. If both original and replacement are simultaneously pending in the mempool, should a distinct status (e.g. `pending` with competing replacement indicator) avoid falsely claiming the original is already replaced before inclusion?

## Proposed Acceptance Test
Deterministic RPC fixture with both `HASH_ORIG` and `HASH_REPL` pending at the same nonce asserting the chosen truthful semantics (never claiming final replacement before inclusion, and never hiding a verified linked replacement from the user).
