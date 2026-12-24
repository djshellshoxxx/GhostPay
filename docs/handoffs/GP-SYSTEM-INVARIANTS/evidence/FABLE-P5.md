# Evidence Bundle: FABLE-P5 (`FABLE-INV-05` / `INV-C03`)

- **Priority:** 5 (Outcome resolution accuracy / competing replacement visibility)
- **Risk class:** Model vs production disagreement on pending replacement transactions
- **Base SHA:** `e0ddf7598fdadd266a674d96f9126107174cbea1` (`origin/main`)
- **Peer PR Reconciliation:** PR `#908` (`feat/c07-durable-payment-attempts`, head `eae5cbe2`, OPEN ready-for-review) modifies `attemptJournalStorage.ts` and `duplicateAttemptJournal.ts` only — it does **NOT** modify `apps/web/src/lib/attemptStatus.ts`. `INV-C03` remains unchanged on `#908`.
- **Verbatim code excerpt (`apps/web/src/lib/attemptStatus.ts:160-175`):**
  ```ts
    const receipt = await fetchReceipt(rpc, hash, tx);
    if (receipt !== undefined) {
      const outcome = await canonicalOutcome(rpc, receipt, tx);
      if (outcome !== undefined) return { ...outcome, nonce };
      reorged = true;
    } else if (tx.inclusion !== undefined) return unusable();
    if (await accountNonce(rpc, attempt.account) <= BigInt(nonce)) return { state: 'pending', reorged, nonce };
  } else reorged = await receiptWithoutTx(rpc, hash);
  if (nonce === undefined) return { state: 'not-found', reorged };
  const replaced = await resolveReplacements(rpc, attempt, nonce);
  if (replaced !== undefined) return replaced;
  const latest = await accountNonce(rpc, attempt.account);
  if (latest > BigInt(nonce)) return { state: 'nonce-consumed', nonce, accountNonce: latest };
  return tx === undefined ? { state: 'not-found', reorged } : { state: 'pending', reorged, nonce };
  ```

## Approved Requirement
When a payer submits a speed-up or cancel replacement transaction and links its verified hash to a recorded attempt (`linkReplacement`), outcome resolution must truthfully surface pending/confirmed/reverted replacement state (`ESSENTIAL_FEATURE_MATRIX.md` P0-JRNL, `SECURITY_FINDINGS.md` REV-L4).

## Minimized Counterexample
1. Attempt recorded with `hash = HASH_ORIG`, `nonce = 7`, and verified linked replacement `HASH_REPL` (`addReplacement`).
2. RPC serves both `HASH_ORIG` and `HASH_REPL` as pending (`blockNumber: null, blockHash: null`) with `eth_getTransactionCount(account, 'latest') === 7` (`<= nonce`).
3. `resolveAttempt(rpc, attempt)` hits line 166 and returns `{ state: 'pending', reorged: false, nonce: 7 }` without calling `resolveReplacements` (line 169).
4. Once `HASH_ORIG` disappears from mempool, the exact same linked replacement immediately surfaces as `{ state: 'replaced', hash: HASH_REPL, kind: 'different-call', outcome: { state: 'pending' } }`.

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C03"
```

## Specific Questions for Fable
1. Is returning `{ state: 'pending' }` at line 166 intentional while both `HASH_ORIG` and `HASH_REPL` compete in the mempool (because either could still mine — returning `{ state: 'replaced' }` early would overstate replacement before inclusion)?
2. Or should `resolveSubmitted` still consult `resolveReplacements` when `(attempt.replacements?.length ?? 0) > 0` to surface a distinct competing-replacement indicator (and catch the stale-node case where `HASH_REPL` already mined while `HASH_ORIG` still lingers in a lagging RPC)?

## Proposed Acceptance Test
Deterministic RPC fixture with both `HASH_ORIG` and `HASH_REPL` pending at the same nonce (plus stale-node case where `HASH_REPL` is confirmed while `HASH_ORIG` lingers) asserting the chosen truthful semantics.
