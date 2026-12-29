# `packages/ux-vault` Scoped Engineering Guide

Load this file only when working inside `packages/ux-vault/` or encrypted backup/recovery formats. Global rules and owner directives live in root [AGENTS.md](../../AGENTS.md).

## Role & dependents

Pure TypeScript encrypted vault and portable recovery format library (`@ghostpay/ux-vault`, lean Pages beta core). Depends on `@ghostpay/core-crypto`, `@ghostpay/invoice-schema`, and `@ghostpay/chain-adapters`. Consumed by `apps/web` and `packages/cli`, with format parity checked against standalone offline readers in `tools/offline-recovery/` and `tools/payment-journal-reader/`.

## Source layout (`packages/ux-vault/src/`)

- **Spec 18 seller keystore envelope:** `keystore-portable.ts` (vectors: `test-vectors/seller-keystore-v1.json`, `keystore-portable.vectors.test.ts`)
- **Spec 19 backup inventory envelope:** `backup-inventory.ts` (vectors: `test-vectors/backup-inventory.json`, `backup-inventory.vectors.test.ts`)
- **Encrypted local reconciliation vault (v1/v2/v3):** `reconciliation-portable.ts`, `reconciliation-amounts.ts` (vectors: `test-vectors/reconciliation.json`, `reconciliation-vectors.test.ts`)
- **Portable tag/contact vaults & merging:** `portable.ts`, `backup.ts`, `envelope.ts`, `merge.ts`, `contacts.ts`, `schema.ts`, `search.ts`, `seller-scope.ts`, `confusables.ts`, `portable-errors.ts`

## Recovery & format invariants

- **Never silently change persisted envelope formats, AAD domain strings, KDF cost parameters, or passphrase normalization.** Frozen byte-level vectors live in `test-vectors/` (generated independently without importing `@ghostpay/*`).
- Fail closed on unreadable/corrupt envelopes, unsupported future versions, or over-limit imports; never lose or silently evict local recovery records.
- Do not log or include decrypted keys, passphrases, or secret plaintext in errors, tests fixtures (use synthetic fixtures only), or docs.
- Remember P07 encrypted device sync is stopped/excluded (`STOP_WORK_20261125.md`); manual encrypted export/import and fresh-browser recovery remain mandatory core scope.

## Targeted checks

```bash
# Single test file (fast iteration)
npm exec -w packages/ux-vault -- vitest run src/backup-inventory.vectors.test.ts --coverage=false

# Verify frozen independent vector generators (when vectors are touched)
node test-vectors/generate-backup-inventory.mjs --check
node test-vectors/generate-attempt-journal.mjs --check

# Rebuild dist/ and run workspace + affected consumer checks
npm run build -w packages/ux-vault
npm run typecheck -w packages/ux-vault && npm run lint -w packages/ux-vault && npm test -w packages/ux-vault

# Offline reader parity checks (pure Node, no build step needed)
node tools/offline-recovery/test.mjs && node tools/payment-journal-reader/test.mjs
```
