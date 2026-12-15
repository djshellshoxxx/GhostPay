# Evidence Bundle: FABLE-P3 (`FABLE-INV-04` / `INV-C07`)

- **Priority:** 3 (Recovery & sole-copy custody integrity / L1-01)
- **Risk class:** Cross-tab vault deletion during async scrypt unlock window
- **Base SHA:** `e0ddf7598fdadd266a674d96f9126107174cbea1` (`origin/main`)
- **Peer PR Reconciliation:** PR `#914` (`feat/c03-vault-state-session-locking`, head `a364e421`, OPEN ready-for-review) modifies `appLock.ts`, `idbStore.ts`, `secret-box`, and `ux-vault` — it does **NOT** modify `apps/web/src/lib/keyVault.ts` or `apps/web/src/lib/session.ts`. Both `INV-C07` and routine defect `INV-C06` (`session.ts:192`) remain unchanged on `#914`.
- **Source lines:**
  - `apps/web/src/lib/keyVault.ts:345-362,385-400` (`unlockEncryptedVault`, `loadedKeysRecoverable`)
  - `apps/web/src/lib/session.ts:578-595` (`importKeystore`)

## Approved Requirement
Seller keys must never be treated as backed up / `verified: true` when no verified external copy or surviving browser vault record exists (`L1-01`, `GP-PAGES-02`).

## Exhaustive Call-Site Audit of `getSessionBackup` / `loadedKeysRecoverable` / `clearSession` (Pre-Audited)
Every production call site in `apps/web/src/**` was audited to save Fable repo scanning:
- **ALL 5 destructive/replace/template paths ALREADY call live `loadedKeysRecoverable()` (IDB re-read) before wiping or overwriting keys:**
  1. `apps/web/src/views/SellerKeys.tsx:393-400` (`onUnlockVault` replace check)
  2. `apps/web/src/views/SellerKeys.tsx:434-440` (`onWipe` manual wipe)
  3. `apps/web/src/AppShell.tsx:222-235` (`finishLock` idle auto-wipe)
  4. `apps/web/src/components/StealthExportRecovery.tsx:155-180` (recovery import overwrite)
  5. `apps/web/src/lib/merchantTemplate.ts:71,84` (template custody guard)
- **ONLY 2 surfaces read `getSessionBackup().verified` without re-reading IDB:**
  1. Non-destructive UI status badges (`BackupPanel.tsx:41` `keyStatus = backup?.verified === true ? 'done' : ...`, `SellerKeys.tsx:35,62`, `AppShell.tsx:125`) — displays stale "Done / backed up" immediately after the race until a later IDB read.
  2. Programmatic `unlockEncryptedVault` guard (`keyVault.ts:347,358` checks `getSessionBackup()?.verified === false` synchronously before/after `store.get()` if called directly outside `SellerKeys.tsx`).

## Minimized Counterexample
1. Tab 1 starts `unlockEncryptedVault(passphrase, store)` and reads `ciphertext` from IndexedDB (`keyVault.ts:351`).
2. `unlockEncryptedVault` awaits async scrypt inside `importKeystore(ciphertext, passphrase, signal, 'vault')` (`session.ts:583`, ~1–2s).
3. While Tab 1 awaits scrypt, Tab 2 deletes the vault record from IndexedDB.
4. Tab 1 finishes scrypt; `sessionRevision` did not change, so `importKeystore` installs keys with `{ from: 'vault', record: ciphertext }`, setting `vaultStored: true` and `getSessionBackup().verified === true` even though IndexedDB is empty.
5. Only a later `loadedKeysRecoverable(store)` re-read detects deletion and flips `verified -> false` (preserving `vaultStepUp: true`).

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C07"
```

## Specific Questions for Fable
1. Given that all UI wipe paths already call `loadedKeysRecoverable()`, should `unlockEncryptedVault` perform one immediate post-`importKeystore` `store.get()` re-check (calling `forgetSessionVaultCopy(ciphertext)` if `stored !== ciphertext`) so `BackupPanel` and programmatic callers never observe stale `verified: true` after the ~1–2s scrypt window?
2. Should `unlockEncryptedVault` reject or still return the unlocked session (with `verified: false, vaultStepUp: true`) if the vault disappeared during scrypt?

## Proposed Acceptance Test
Deferred-`KeyVaultStore` regression deleting the vault during scrypt and asserting `getSessionBackup()?.verified === false` immediately upon `unlockEncryptedVault` resolution while `vaultStepUp === true` remains armed (`L1-02`).
