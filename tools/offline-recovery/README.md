# GhostPay Standalone Offline Browser Recovery Utility

An independent, single-file HTML browser utility for decrypting and verifying GhostPay backups completely offline — without Node.js, without the GhostPay web app, without network access, and without writing to browser storage.

## Supported Recovery Formats

1. **Seller Keystore v1 (`ghostpay-keystore.json`)** — Spec 18b (`GhostPay.keystore.v1`). Verifies all three keys (`spendingKey`, `viewingKey`, `signingKey`), checks key/meta-address/signer bindings, and immediately wipes the invoice-signing key without ever exposing it.
2. **Spec 18 Stealth Formats** — Spec 18a:
   - `ghostpay-stealth-public-v1` (public payment record, internal `publicKey`/`stealthAddress` consistency check)
   - `ghostpay-stealth-keypair-v1` (single or bulk encrypted payment keys, `GhostPay.stealth-keypair.v1`)
   - `ghostpay-stealth-master-v1` (encrypted master spending & viewing keys, `GhostPay.stealth-master.v1`)
   - `ghostpay-stealth-private-key.txt` (raw single payment key text)
3. **Offline ERC-5564 Scheme-1 Derivation** — Derives and verifies one-time stealth payment private keys offline from unlocked Seller Keystore v1 or Master Stealth Backup v1 keys plus a `ghostpay-stealth-public-v1` record or raw announcement JSON. Fails closed (`notOwned`) if the derived address does not match.
4. **Encrypted Tag Archive (`.gpa`, `GPA1`)** — Decrypts and authenticates client tag backups and lists any embedded encrypted reconciliation history chain IDs.
5. **Authenticated Encrypted Backup Inventory (`ghostpay-backup-inventory-v1`)** — Decrypts backup manifests (`GhostPay.backup-inventory.v1`), SHA-256 checks every selected backup file, flags missing/tampered/extra files, and enforces verified key backup presence (`seller-keystore-v1` or `stealth-master-v1`) for `tor-ephemeral` sessions before closing Tor Browser.

## Independence & Security Properties

- **Zero `@ghostpay/*` runtime imports**: `crypto-core.ts` and `app.ts` independently implement the normative specs using only `@noble/curves`, `@noble/hashes`, and browser WebCrypto (`crypto.subtle`).
- **Deterministic single-file HTML with strict SHA-256 CSP**: `build.mjs` bundles `app.ts` as an IIFE with Vite, hashes the exact inline `<style>` and `<script>` blocks, and injects:
  ```html
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-...'; style-src 'sha256-...'; connect-src 'none'; form-action 'none'; base-uri 'none'">
  ```
- **Zero network, zero storage**: Never calls `fetch`, `XMLHttpRequest`, or `WebSocket`, never loads external fonts/assets, and never writes to `localStorage`, `sessionStorage`, `indexedDB`, or cookies.
- **Masked-by-default keys & explicit wipe**: Private keys stay masked until explicitly revealed per key, are never placed in `aria-live` status regions, include the original-payer refund warning beside payment keys, and are zeroized in memory (along with removing all rendered DOM nodes) when clicking **Clear & wipe screen** or closing the tab.
- **Safe untrusted text rendering**: Tag labels, notes, and filenames are rendered via `textContent` inside `<bdi dir="auto">` (no `innerHTML`).

## Build & Verify

```bash
# Build a deterministic standalone offline HTML file (refuses to overwrite existing paths):
node tools/offline-recovery/build.mjs /tmp/ghostpay-offline-recovery.html

# Typecheck & lint:
npx tsc -p tools/offline-recovery/tsconfig.json --noEmit
npx eslint --config eslint.config.js tools/offline-recovery/crypto-core.ts tools/offline-recovery/app.ts

# Unit, official test-vector, parity, and reproducible-build tests:
node --test tools/offline-recovery/test.mjs

# Real offline headless Google Chrome QA (desktop 1280x844 + mobile 390x844):
node tools/offline-recovery/browser-test.mjs
```

> **Note:** A key/address match proves cryptographic ownership of the stealth address only; it does not verify on-chain balance, confirmation, or finality. Never share a payment private key with the original payer (for example, as a refund) or with anyone who holds your private viewing key.
