# Evidence Bundle: FABLE-P3 (`FABLE-INV-04` / `INV-C07`)

- **Priority:** 3 (Recovery & sole-copy custody integrity / L1-01)
- **Risk class:** Cross-tab vault deletion during async scrypt unlock window
- **Base SHA:** `b40f2eca49318539a3c118d5a5bc797d7bd08f25` (`origin/main`)
- **Active owner:** PR `#914` (`feat/c03-vault-state-session-locking`, `a364e421`)
- **Source lines:**
  - `apps/web/src/lib/keyVault.ts:345-362,385-400` (`unlockEncryptedVault`, `loadedKeysRecoverable`)
  - `apps/web/src/lib/session.ts:578-595` (`importKeystore`)

## Approved Requirement
Seller keys must never be treated as backed up / `verified: true` when no verified external copy or surviving browser vault record exists (`L1-01`, `GP-PAGES-02`).

## Minimized Counterexample
1. Tab 1 starts `unlockEncryptedVault(passphrase, store)` and reads `ciphertext` from IndexedDB (`keyVault.ts:351`).
2. `unlockEncryptedVault` calls `importKeystore(ciphertext, passphrase, signal, 'vault')`, which awaits async scrypt decryption (`session.ts:583`, ~1-2s).
3. While Tab 1 awaits scrypt, Tab 2 deletes the vault record from IndexedDB.
4. Tab 1 completes scrypt; `sessionRevision` in Tab 1 did not change, so `importKeystore` installs keys with `{ from: 'vault', record: ciphertext }`, setting `vaultStored: true` and `getSessionBackup().verified === true` even though IndexedDB is now empty.
5. Only a later explicit `loadedKeysRecoverable(store)` re-read detects the missing vault and corrects `verified` to `false`.

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C07"
```

## Expected vs Actual
- **Independent model expectation:** Custody `vaultStored` should reflect actual IndexedDB presence at install time (or re-verify post-scrypt before marking `verified: true`).
- **Actual (`origin/main` `b40f2eca`):** `getSessionBackup()?.verified === true` immediately after unlock despite prior deletion; `loadedKeysRecoverable(store)` subsequently returns `false` and flips `verified` to `false` (retaining `vaultStepUp: true`).

## Approaches Attempted / Why Blocked Without Fable
- Re-reading `store.get()` after `importKeystore` (before returning from `unlockEncryptedVault`) closes the slow scrypt window, but still leaves a tiny race unless coordinated across tabs; conversely, holding an IndexedDB transaction across scrypt is impossible in IndexedDB (auto-commits on microtask turn).

## Specific Questions for Fable
1. Should `unlockEncryptedVault` re-read `store.get()` immediately after `importKeystore` resolves (calling `forgetSessionVaultCopy(ciphertext)` if `stored !== ciphertext`) so `verified` is accurate immediately after unlock?
2. Are there any UI/wipe code paths between `unlockEncryptedVault` completion and `loadedKeysRecoverable` that trust `getSessionBackup().verified === true` without re-reading IDB?

## Proposed Acceptance Test
Deferred-`KeyVaultStore` regression deleting the vault during scrypt and asserting `getSessionBackup()?.verified === false` immediately upon `unlockEncryptedVault` resolution (while `vaultStepUp === true` remains armed per L1-02).
