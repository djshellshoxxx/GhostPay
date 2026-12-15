# Feature C04 Handoff — Encrypted Backups and Independent Recovery (Disjoint Core)

- **Feature:** C04 (Encrypted backups and independent recovery — disjoint core)
- **Status:** `MERGE_READY` (`AUDIT_COMPLETE`, `QA_COMPLETE`; live approved-testnet external-wallet recovery & external third-party professional security audit are `EXTERNAL_QUALIFICATION_BLOCKED` in this VM)
- **Worker:** Antigravity (Wave 6)
- **PR:** https://github.com/djshellshoxxx/GhostPay/pull/931
- **Branch:** `feat/c04-encrypted-backups-independent-recovery`
- **Worktree:** `/home/antigravity/djshellshoxxx/GhostPay-c04`
- **Base SHA:** `e0ddf7598fdadd266a674d96f9126107174cbea1`
- **Final Engineering HEAD:** `c6d9f35deaf13e5b7aa44a8b65f0f305b14e508b` (verified below; this commit adds docs/evidence only)

---

## 1. Disjoint File Ownership & Boundaries

### Owned Production Files (6)
- [`packages/ux-vault/src/keystore-portable.ts`](../../packages/ux-vault/src/keystore-portable.ts)
- [`packages/ux-vault/src/tag-archive-portable.ts`](../../packages/ux-vault/src/tag-archive-portable.ts)
- [`apps/web/src/lib/tagArchive.ts`](../../apps/web/src/lib/tagArchive.ts)
- [`packages/cli/src/backup-data.ts`](../../packages/cli/src/backup-data.ts)
- [`packages/cli/src/commands/backup.ts`](../../packages/cli/src/commands/backup.ts)
- [`scripts/recovery/stealth-export-recover.mjs`](../../scripts/recovery/stealth-export-recover.mjs)

### Owned Tests, Fuzz, E2E & Handoff Files (8)
- [`packages/ux-vault/src/c04.backupRecovery.test.ts`](../../packages/ux-vault/src/c04.backupRecovery.test.ts)
- [`packages/cli/src/c04.backupRecovery.test.ts`](../../packages/cli/src/c04.backupRecovery.test.ts)
- [`apps/web/src/lib/c04.backupRecovery.test.ts`](../../apps/web/src/lib/c04.backupRecovery.test.ts)
- [`apps/web/src/lib/c04.backupRecovery.fuzz.nocov.test.ts`](../../apps/web/src/lib/c04.backupRecovery.fuzz.nocov.test.ts)
- [`apps/web/e2e/c04-backup-recovery.spec.ts`](../../apps/web/e2e/c04-backup-recovery.spec.ts)
- [`docs/ai/ACTIVE_WORK.md`](../ai/ACTIVE_WORK.md)
- [`docs/handoffs/C04_BACKUP_INDEPENDENT_RECOVERY_20261208.md`](./C04_BACKUP_INDEPENDENT_RECOVERY_20261208.md)
- [`docs/handoffs/c04-evidence/summary.json`](./c04-evidence/summary.json)

### Preserved Off-Limits & Stop-Work Boundaries
- Left untouched: `packages/ux-vault/src/{backup,envelope,stealth-export-portable,vault}.ts` (`#914`/`#919`/`#886`), `apps/web/src/lib/{paymentKeyExport,stealthExport}.ts` (`#919`/`#886`), `scripts/recovery/stealth-export-recover.test.mjs` (`#919`), `apps/web/src/components/{SecretBackup,StealthExportArchive,StealthExportRecovery}.tsx` (`#906`), `apps/web/locales/*.json`, and `apps/web/src/i18n/securityKeys.ts`.
- Respected `docs/ai/STOP_WORK_20261125.md`: zero activation/changes for excluded features (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07`); `P13`/`P14` kept dormant.
- Respected `automation/ghostpay-integration-lock` (gen 81): PR `#931` stays open/ready for integration review and was NOT merged.

---

## 2. Hardening Implemented

1. **`keystore-portable.ts`**: Non-string passphrase fail-closed checks (`passphraseStrength`, `passphraseProblemMessage`, `decryptKeystore`), non-`Uint8Array`/non-object `secrets` guard (`error.keystore.invalidKeys`), pre-KDF `meta` (`metaAddress`, `signer`) and `options` type/array guards (`error.keystore.invalidFile` / `error.keystore.invalidScryptCost`), and explicit `spendingPublicKey === viewingPublicKey` rejection in `validateKeystoreEnvelope`.
2. **`tag-archive-portable.ts`**: `!(bytes instanceof Uint8Array)` guard in `parseHeader`, strict non-array object / array-of-objects guards on `contents`, `options`, and `records` items in `encodeArchive`, plus pre-parse/post-KDF `AbortSignal` and non-string passphrase refusal in `decodeArchive`.
3. **`apps/web/src/lib/tagArchive.ts`**: Null `vault`/locked guards, 32-byte `Uint8Array` `viewingKey` validation, `SecretScalar`-safe `Uint8Array.from(viewingKey)` copy + `finally` zeroization, null/non-object `options` guard, and pre-KDF mode + `AbortSignal` checks in `previewArchiveImport`.
4. **`packages/cli/src/backup-data.ts`**: Non-`Uint8Array` guard, pre-decode `bytes.byteLength > MAX_VAULT_BYTES` bound, strict JSON parse wrapped as `BACKUP_INVALID` (no `JsonParseError` escape), narrowed `/^GPA[0-9]/` and integer `ghostpay-reconciliation` `version` checks so non-versioned corrupt inputs return `BACKUP_INVALID` instead of `BACKUP_UNSUPPORTED_VERSION`, while preserving `BACKUP_UNSUPPORTED_VERSION` classification on future keystore/reconciliation integer versions.
5. **`packages/cli/src/commands/backup.ts`**: Caught invalid zero/`>= n` 32-byte scalars in `backup create` (`BAD_SECRET` instead of `INTERNAL`), enforced pairwise independence (`spending !== viewing`, `signing !== spending`, `signing !== viewing`) across `create` and `generate`, refused resolved in-place `--in` === `--out` in `backup rekey` even under `--force` (`OVERWRITE_REFUSED`), validated outputs pre-write, and emitted output `sha256` digests on `create`, `generate`, `rekey`, and non-dry-run `restore`.
6. **`scripts/recovery/stealth-export-recover.mjs`**: Guarded `deriveFromAnnouncement(pair, ...)` against `null`/non-object pairs and out-of-range/non-`Uint8Array` `spendingKey`/`viewingKey`; enforced `ASCII` + `parseStrictJson` + `LIMITS.keypairFileBytes` + `LIMITS.maxPayments` on inline `--scan-announcement` (`UsageError` exit `2` on JSON errors vs `RecoveryError('tooLarge')` exit `1` on size/count caps); exported `MAX_PASSPHRASE_BYTES = 4096` enforced for both piped stdin (accepting plain `Uint8Array` chunks and wiping every chunk + concatenated buffer in `finally`) and TTY raw-mode input (normalizing `Buffer` chunks, cleaning `data`/`end`/`close`/`error` listeners, restoring `setRawMode(false)` in `finally`, and clearing the local `pass` string on settle).

---

## 3. Independent AI Audit & Repair Loop

- Invoked read-only `research` subagent (`C04 Independent Auditor`, conversation `5c53a8dac998a7b4422b36d84e185733`) on `origin/main...c148b443`.
- **Results:** `0 Critical`, `0 High`, `3 Medium`, `5 Low`, `1 Info` — zero boundary violations.
- **TDD Repair (committed at `e3195fcd` and test timeouts tuned at `c6d9f35d`):**
  - **Med-1** (`backup-data.ts` + fuzz): wrapped `parseStrictJson` in `BACKUP_INVALID`; tightened Campaign 3 `isErrorWithSafeShape` strictly to `CliError`, `PortableVaultError`, `VaultError`.
  - **Med-2** (`commands/backup.ts`): mapped invalid secp256k1 scalar errors in `backup create` to `usageError('BAD_SECRET', ...)`.
  - **Med-3** (`stealth-export-recover.mjs`): switched `Buffer.isBuffer(c)` check to `c instanceof Uint8Array` so plain `Uint8Array` piped chunks decrypt and wipe properly.
  - **Low-4** (`backup-data.ts`): restricted `BACKUP_UNSUPPORTED_VERSION` to digit/integer versions (`/^GPA[0-9]/`, `Number.isInteger(object['version'])`).
  - **Low-5** (`keystore-portable.ts`, `tag-archive-portable.ts`): added pre-KDF `meta`/`options`/`records[]` structural guards.
  - **Low-6** (`stealth-export-recover.mjs`): added non-null `pair` check in `deriveFromAnnouncement` and hardened TTY `setRawMode(true)`/`end`/`close`/`error`/`pass` cleanup.
  - **Low-7** (`apps/web/src/lib/tagArchive.ts`): added null `vault`/`options` guards and replaced `.slice()` with `Uint8Array.from(viewingKey)`.
  - **Low-8** (all 5 C04 test/fuzz/E2E suites): wiped `privBytes`, tightened bare `.toThrow()` assertions to exact classes/codes, added pre-reload storage/DOM non-leakage and recovered `spendHex`/`viewHex` non-leakage assertions.
  - **Info-9** (retained documented behavior): passphrase cap remains `1024` UTF-8 bytes in `@ghostpay/cli`, `4096` in `stealth-export-recover.mjs`, and uncapped in portable browser codecs so existing web backups remain openable across recovery tools.
- **Limitation Disclaimer:** An independent AI review is not a substitute for an independent third-party professional security audit.

---

## 4. Verification Evidence (Pinned to Final Engineering HEAD `c6d9f35deaf13e5b7aa44a8b65f0f305b14e508b`)

| Check | Result | Details |
| --- | --- | --- |
| `@ghostpay/ux-vault` & `@ghostpay/cli` builds | PASS | Clean `tsc -p tsconfig.build.json` (`e3195fcd`, source unchanged in `c6d9f35d`) |
| `@ghostpay/ux-vault` V8 coverage (6 files) | PASS | `6/6` files, `183/183` tests (`360.16s`); `keystore-portable.ts` `97.95%` Stmts / `95.38%` Branch / `100%` Funcs / `99.43%` Lines; `tag-archive-portable.ts` `89.87%` Stmts / `85.48%` Branch / `100%` Funcs / `99.12%` Lines (combined `94.77%` / `91.53%` / `100%` / `99.31%`) |
| `@ghostpay/cli` V8 coverage (3 files) | PASS | `3/3` files, `31/31` tests (`397.87s`); `backup-data.ts` `96.55%` Stmts / `94.20%` Branch / `94.44%` Funcs / `98.85%` Lines; `commands/backup.ts` `99.31%` Stmts / `98.27%` Branch / `100%` Funcs / `100%` Lines (combined `98.08%` / `96.06%` / `96.66%` / `99.53%`) |
| `@ghostpay/web` V8 coverage (7 files) | PASS | `7/7` files, `122/122` tests (`544.10s`); `src/lib/tagArchive.ts` `100%` Stmts / `97.14%` Branch / `100%` Funcs / `100%` Lines |
| Standalone recovery (`node --test`) | PASS | `47` total, `46` pass, `0` fail, `1` conditional skip (`40.19s`) across 4 scripts (`seller-keystore-recover.{test,fuzz}.test.mjs`, `stealth-export-recover.test.mjs`, `erc20-backup-recovery.test.mjs`) |
| `110,000`-case `nocov` fuzz | PASS | `6/6` campaigns (`65.96s`), seeds `2026120860`–`2026120865` (`25k` + `25k` + `20k` + `20k` + `10k` + `10k`) |
| Root `npm run typecheck` | PASS | All workspaces passed |
| ESLint + syntax check | PASS | `npm run lint -w @ghostpay/web` + targeted `npx eslint` on all 10 C04 TS/TSX files + `node --check scripts/recovery/stealth-export-recover.mjs` (`0` errors, `0` warnings) |
| Web builds (`full` / `lean`) | PASS | `full`: `1109` modules, `21` files scanned; `lean`: `870` modules, `19` files scanned; bundle scans passed |
| CI security scans | PASS | `ci:scan-secrets` OK; `ci:check-tx-origin` OK (`40` `.sol` files) |
| Chrome Playwright (`full`, desktop) | PASS | `7` passed, `1` skipped (`1.8m`) (`c04-backup-recovery.spec.ts` `4/4`, `backup-panel`, `product-backup-retry`, `independent-keystore-recovery`; `GHOSTPAY_CHROMIUM=/opt/ms-playwright/chromium-1255/chrome-linux64/chrome`) |
| Chrome Playwright (`lean`, desktop) | PASS | `4` passed, `2` skipped (`1.4m`) (`3/3` non-skipped `c04-backup-recovery` + `lean` `backup-panel`) |

*(Note: Subset V8 measurements used `--coverage.include=...` with `--coverage.thresholds.*=0` so package-wide thresholds did not abort subset runs.)*

---

## 5. External Qualification Blockers & Documentation Note

- **Blocked external qualifications (`EXTERNAL_QUALIFICATION_BLOCKED`):**
  - Live approved-testnet end-to-end sweep/spending from independently recovered stealth keys into external wallets.
  - Physical mobile hardware device camera/file-picker verification (Playwright ran desktop Chromium only).
  - Independent third-party professional security audit (AI audit only in VM).
- **Documentation tooling note:** Context7 MCP is unavailable in this VM; APIs (`vitest@5.0.5`, `fast-check@4.10.2`, `@playwright/test@1.64.1`, `@noble/curves`, `@noble/hashes`, `viem`, `node:crypto`) were verified directly against lockfile-pinned `node_modules` and workspace source.
