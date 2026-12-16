TASK | W4 GP-RAILGUN-01: RAILGUN recovery, inventory, journal sync and restore state machine for the dormant settlement-railgun adapter. TDD, no new deps, WebCrypto for digests only, no new backup format.

SCOPE | Only packages/settlement-railgun/src/recovery/** was touched (index.ts edited from its `export {};` scaffold; every other file is new). No commit, push or branch change. No files outside scope edited. No lockfile or package.json change. Worktree /home/user/wt/w4-recovery, branch nodata/quirky-franklin-vz6apa-w4-recovery. The harness node_modules (/home/user/wt/w1-sdk/...) was read only.

RESULT | Done, with every check green. Public entry is src/recovery/index.ts; the package src/index.ts already does `export * from './recovery/index.js'`.
- RAILGUN_RECOVERY_REQUIREMENTS: 10 frozen descriptors.
  - offlineCapable true only for: wallet-seed-backup, recovery-inventory, intent-journal, wallet-creation-blocks, engine-db-encryption-key.
  - Need network: utxo-merkletree, wallet-notes, nullifier-status, txid-merkletree, poi-status.
- Typed inventory: buildInventory / encodeInventory / decodeInventory / checkInventoryCompleteness / railgunWalletFingerprint.
  - Envelope: `ghostpay.railgun-recovery-inventory/v1`, then a `sha256:` line, then canonical JSON.
  - The version is read from raw header bytes before any body parse, so an unknown version is refused, never parsed best-effort.
  - Any byte corruption fails closed. Non-canonical bodies are refused. Verified inventories are branded via a WeakSet.
  - The fingerprint is a tagged SHA-256 of the 0zk address, never the mnemonic.
  - A missing creation block makes the scan start at the contract start block and is flagged. A creation block later than known activity is ignored and flagged. No start block at all makes the inventory incomplete.
  - If the journal has a submitted or included intent that the inventory lacks, the inventory is incomplete. journalCoverage 'lost' is always incomplete.
- assertRailgunSpendSafeguards: checks in order UNVERIFIED > BACKUP_UNCONFIRMED > INCOMPLETE > RESTORE_REQUIRED > UNRECONCILED_INTENTS > SCAN_INCOMPLETE > SCAN_STALE (defaults: 600 s age, 32 blocks lag), then settlement-provider assertRecoverySafeguards.
- restoreRailgunWallet: restore-required > balances-unverified > reconciling > restored.
  - The fingerprint is checked before any session write, so wrong credentials give WRONG_CREDENTIALS and are never reported as recovered.
  - Lease lock with CAS session: a concurrent attempt gets RESTORE_IN_PROGRESS; a stale writer gets SESSION_CONFLICT; an older inventory gets INVENTORY_ROLLBACK.
  - Checkpoint resume is used only when the engine still holds the wallet and its scan height.
  - Reconciliation uses receipt + contract nullifiers. Outcomes: confirmed, included, failed, not-sent, unresolved, conflict. Each comes with a recommendedState for SettlementGuard.advance(reconciled:true); this module never writes the journal.
  - The report always has canSpend:false and carries nextInventory.
  - Re-running is idempotent only while the engine still holds the scanned ranges.
- README.md covers the offline vs online split, storage through existing ports (needs owner approval to enter the shipped backup format), port contracts, the reason table, and upstream facts with file paths.
- Late self-review found 2 bugs, each fixed test-first (RED confirmed, then GREEN):
  - (a) Deadlock: a second storage loss after a finished restore with the same inventory returned the stale 'restored' report forever while the gate blocked. Now it rescans.
  - (b) A same-sequence session with a different chain plan could crash report(). Now it fails closed with SESSION_CORRUPT.

EVIDENCE | All commands run in /home/user/wt/w4-recovery/packages/settlement-railgun. Setup (earlier): `npm ci --ignore-scripts --prefer-offline --no-audit --no-fund && npm run build:libs` in the worktree, EXIT 0.
- `npx vitest run src/recovery --coverage=false`: 6 files, 86/86 passed, 0 failed, Duration 40.36 s (real 40.98 s), EXIT 0.
  - Per file: inventory.test 23, inventory.fuzz.test 6, restore.test 32, safeguards.test 10, requirements.test 5, recovery.edge.test 10.
- Seeded fuzz/property cases on inventory parsing, integrity and versioning: 5,500 total (1,200 round-trip, 1,500 single-byte corruption, 800 truncation/extension, 1,000 unknown versions, 600 arbitrary JSON with a valid digest, 400 field mutations incl. __proto__). There is also a 1,500-run property in safeguards: pass iff all conditions hold.
- `npx tsc -p tsconfig.json --noEmit`: EXIT 0, no output.
- `npx eslint --config ../../eslint.config.js src/recovery`: EXIT 0, no output.
- `npx vitest run src/recovery --coverage --coverage.include='src/recovery/**'`: 86/86 passed, real 45.6 s, EXIT 0.
  - All files: Stmts 98.3%, Branch 96.98%, Funcs 100%, Lines 100%. codec.ts 100/98.38; inventory.ts 98.66/98.74; restore.ts 97.28/94.61 (Stmts/Branch).
  - The log also has a non-fatal "Failed to parse README.md, excluding it from coverage" (PARSE_ERROR) because the include glob matches the .md file.
  - Re-run with `--coverage.include='src/recovery/**/*.ts'` gives identical numbers and no error, EXIT 0.
- `bash scripts/scan-secrets.sh` (repo root): EXIT 0, "OK". It only git-greps tracked files, so my untracked files are not covered by it. A direct grep of the same patterns over src/recovery found 0 hits. A grep for Math.random, eval(, innerHTML and console.* found 0 hits. The forbidden-claims grep (FORBIDDEN regex + audited/deployed) found only a test title.
- Logs: /tmp/claude-0/s/075276588083/scratchpad/w4-final-test.log, w4-cov-final.log, w4-cov-ts.log, w4-tsc.log, w4-eslint.log, w4-secrets.log.

FINDINGS |
- MED: The upstream engine stores decrypted received/sent commitments (notes, nullifiers, addresses, POIs) and walletDetails as unencrypted msgpack. Only the `wallet/<id>` record is AES-GCM encrypted. Source: engine 9.9.1 dist/wallet/abstract-wallet.js putEncrypted/getEncrypted. A browser storage dump reveals wallet history.
- MED: On a fresh DB, a wrong BIP39 password or derivation index silently creates a different, empty wallet. Source: engine railgun-wallet.js fromMnemonicWithPassword/loadExisting. Mitigated: the fingerprint is compared before restore (WRONG_CREDENTIALS), and the gate needs a seed-reentry fingerprint match.
- MED: A creation block later than the first activity would make the scan skip notes (abstract-wallet.js scan loop uses creationBlockNumbers as the start). Mitigated: such a creation block is ignored, the scan uses the contract start block, the case is flagged, and the creation block is cleared in nextInventory.
- LOW: An intent that stays unresolved (no receipt, no spent nullifier) blocks spend with no time limit (by design; owner decision below).
- LOW: An inventory is a snapshot. Intents made after the last export are only found via the journal or the chain.
- LOW: The session key `railgun-restore:<fingerprint>` lets anyone who knows the 0zk address recognise the record. The store should be encrypted at rest.
- LOW: The TXID V2 tree syncs from the quick-sync indexer by default (wallet railgun-txid-sync-graph-v2.js). That is an availability dependency, not trust, for POI.
- LOW: Base Sepolia 84532 has no contract start block in shared-models 8.2.3. Without a creation block there, the result is scan-start-unknown and spend stays blocked.
- INFO: The proof cache (wallet proof-cache.js) is in memory only. DB loss mid-submission loses the proved tx, pending POI proofs and the POI status cache. A broadcast tx is found again only through the write-ahead journal's txHash and nullifiers.

UNVERIFIED |
- [UNVERIFIED] Real SDK offline derivation of the 0zk address with no provider (engine + memdown).
- [UNVERIFIED] Whether the chain-agnostic encodeAddress output equals RailgunWalletInfo.railgunAddress byte for byte.
- [UNVERIFIED] Sepolia behaviour: start block 5784866, POI launch block 5944700 (read from shared-models network-config.js only).
- [UNVERIFIED] generatePOIsForWallet after a rescan (needs a POI node).
- All restore tests use a fake port. No live engine or anvil run was done for this module.

Real-SDK checks for a later harness worker (anvil 31337, synthetic mnemonics only, no broadcast to public chains):
1. Derive the 0zk address offline (no provider), compute railgunWalletFingerprint, compare with the inventory.
2. A wrong mnemonicPassword or index derives a different address; expect WRONG_CREDENTIALS before any session write.
3. Shield, then transfer. Wipe the memdown DB. Restore from the creation block and again from block 0; the balances must be equal.
4. Interrupt refreshBalances / rescanFullUTXOMerkletreesAndWallets mid-scan, then resume from the checkpoint and match balances.
5. Reconcile a submitted tx via the receipt and the contract `nullifiers(tree, nullifier)` / Nullified event.
6. Send a tx, wipe the DB, then restore; the intent must reconcile to included/confirmed.
7. Set a creation block after the first shield; show that notes are missed without the fallback and found with it.
8. Run generatePOIsForWallet / refreshReceivePOIsForWallet after a rescan on a POI chain (needs a POI node).
9. Run two tabs concurrently against an IndexedDB-backed RestoreSessionPort; the lock must refuse the second.
10. Implement RestoreSessionPort and RailgunRestorePort adapters (secrets kept in SecretBox; checkpoint interval below lease/2).

BLOCKERS | None.

OWNER DECISIONS NEEDED |
1. Whether to add the inventory to the shipped backup/export format. Today it is opaque bytes stored through Vault.putCache or an encrypted journal payload; it is not in exportBundle backups until approved.
2. journalCoverage 'lost' blocks spend forever. Any override needs a policy and UX.
3. A rule for dropped transactions when an intent stays unresolved indefinitely.
4. Spend gate staleness defaults (600 s, 32 blocks) and restore minConfirmations 12.
5. A contract start block for Base Sepolia, or keep it blocked without a creation block.

FILES CHANGED | All under /home/user/wt/w4-recovery/packages/settlement-railgun/src/recovery/:
- Modified: index.ts
- New, production code: codec.ts, errors.ts, inventory.ts, requirements.ts, safeguards.ts, state.ts, restore.ts
- New, docs: README.md
- New, tests: recovery.testutil.ts, inventory.test.ts, inventory.fuzz.test.ts, requirements.test.ts, safeguards.test.ts, restore.test.ts, recovery.edge.test.ts