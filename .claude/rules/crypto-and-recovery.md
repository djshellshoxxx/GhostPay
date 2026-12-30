---
paths:
  - "packages/core-crypto/**"
  - "packages/secret-box/**"
  - "packages/ux-vault/**"
  - "packages/tx-review/**"
  - "packages/address-safety/**"
  - "packages/invoice-schema/**"
  - "packages/payment-uri/**"
  - "tools/offline-recovery/**"
  - "tools/payment-journal-reader/**"
---

# Crypto, signing & recovery scoped rules

- **Established cryptography only ([OWNER_SCOPE_20261215_PPV2_HOLD.md](../../docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md)):** No custom cryptography and no crypto libraries beyond noble and viem (see [ADR-LOG.md](../../docs/adr/ADR-LOG.md)). Scheme-1 derivation changes require a new scheme ID, updated `test-vectors/`, and differential tests. FHE is canceled.
- **Secret handling:** Keep spending, viewing, and invoice-signing keys inside `SecretBox`/`SecretScalar`; zeroize ephemeral key material where implemented; never leak secret bytes into logs, errors, snapshots, or `structuredClone`.
- **Recovery independence:** Preserve offline recovery and journal-reader independence from the hosted web app; keep backwards compatibility with persisted vault/backup formats.
- **Targeted tests:**
  - Workspace unit test: `npm exec -w packages/<name> -- vitest run src/<file>.test.ts --coverage=false` (finish with `npm test -w packages/<name>` to verify coverage thresholds).
  - Offline tools: `node tools/offline-recovery/test.mjs` and `node tools/payment-journal-reader/test.mjs`.
  - Rebuild modified libraries (`npm run build -w packages/<name>`) before testing downstream dependents.
- **Load `ghostpay-security-invariants`** for any change to crypto, keys, signing, tx-review, or recovery formats.
