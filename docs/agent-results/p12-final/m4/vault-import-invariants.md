# U2: reconciliation vault import invariants (M1/M4)

Files: `packages/ux-vault/src/reconciliation-import.p12f.test.ts`, `packages/ux-vault/src/reconciliation.p12f.testutil.ts`.
Deterministic synthetic data only (fixed key fill 7, signing key fill 9, fixed `now`); no randomness is relied on for assertions
(AES nonces are random, so tests compare decrypted logical state, never ciphertext equality across writes). No fast-check; no seeds.

## Commands and results

| Command | Result |
|---|---|
| `cd packages/ux-vault && npx vitest run src/reconciliation-import.p12f.test.ts --coverage=false` (main, 3 runs) | 36 passed / 36, ~1.0-1.5 s each |
| same, files copied to `.p12f-wt/873/packages/ux-vault/src`, run there, copies deleted | 36 passed / 36 (#873 080d22b3), 1 run |
| `npx eslint --config eslint.config.js <both files>` | clean (initial red: `no-unsafe-*`, `require-await`, fixed in test code) |
| `npm run typecheck -w packages/ux-vault` | clean |
| red-first note | two of my own assertions failed on first run (commit count, receipt count in sweep); both were test arithmetic errors, fixed. No product bug was found in a path I own; none fixed. |

## Coverage of requested items (36 executed cases)

1. Rejected import (15 parametrised + 3 handle-binding): corrupt ciphertext, flipped tag byte, wrong key, truncated (even/odd), extended,
   truncated envelope text, extra/missing envelope field, wrong chain scope, header scope rewritten (AAD), body scope != header, oversize (8,000,001),
   empty, non-JSON, forged preview object, preview of another handle, preview after lock/unlock. Each: rejects, store snapshot byte-identical,
   zero writes, vault state unchanged and still accepts a save.
2. Store failures: quota and abort (store byte-identical, same preview retried successfully); lost ack (`throw-after-commit`): activation rejects,
   store holds the complete merge (never partial), fresh handle sees it, retrying the same preview is idempotent; 4 consecutive CAS conflicts
   reject without applying the import and without losing the rival's four writes.
3. Idempotent re-import: logical state identical, no duplicate record/receipt; preview is single-use; self-export re-import no-op.
4. Concurrency (two handles, shared CAS store, yielding swaps): both backups land, overlapping record not duplicated, pre-existing record kept;
   forced interleave (rival commits between snapshot and CAS) is retried on fresh data; same backup on both handles converges to one copy.
5. Session binding: guard throws between preview and activation (0 writes, store identical), guard flips inside the awaited write (CAS guard throws,
   store identical), `lock()` refuses, plus a sweep over guard-throw position 1..N.
6. See P12F-015 below. 7. See P12F-010 below.

## Observed behaviours worth naming (all executed, asserted as characterization)

- P12F-015 records: same-id record with different content: local wins (amount stays 42). `previewImport.recordCount` is `backup.records.length`
  (counts the conflicting record) and there is no skipped/conflict field for records, so the conflict is silently absorbed, not reported as a conflict.
- P12F-015 receipts: a different signed receipt for an already archived payment. main: both are archived (dedupe by signature only; count 2).
  #873: local kept, `receiptSkippedCount = 1`. The test feature-detects `'receiptSkippedCount' in preview` and asserts each side.
- P12F-010 (documented residual, NOT a security property): delete an archived receipt, then import an older backup: the receipt is re-added
  (no receipt tombstone). Identical on main and #873. Contrast case: a reorg tombstone stays durable against an older backup.
- Residual (sweep, 5): `change()` runs `guard()` after a successful CAS. If the session guard throws at that point the call rejects although the
  write is durable (same externally visible shape as a lost ack). State is never partial: either unchanged or the complete merge. Retrying is safe.
- Activation re-encrypts and writes even for an identical backup (new ciphertext nonce, `writes` increments). Logical state is unchanged.
- P12F-006: see `docs/agent-results/p12-final/repro/P12F-006.md` (preview invalidatedCount is stale at activation; reproduced, N=0 vs M=1, on main and #873).

## Findings (not fixed; owner = #873 / consolidation batch)

- P12F-006: input = preview(B) then another handle `invalidateFrom(100n)` then `activateImport`; expected refusal or the disclosed count;
  actual 1 imported record silently invalidated; `reconciliation-portable.ts` `activateImport` (~line 1322) / `previewImport` (~1304).

## Limitations

- No fast-check campaign here (deterministic example tests per the unit brief); the sweep is bounded (guard position 1..80, stops at first success).
- IndexedDB adapter (`apps/web/src/lib/reconciliationVault.ts` store) not exercised; the in-memory CAS store models its contract
  (value unchanged on failure, guard run before put). Real IDB transaction-abort semantics are unverified here.
- `#873` verified from the read-only worktree at 080d22b3 only; later heads are untested.
