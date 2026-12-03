# Spec 18 recovery qualification: gap report (2026-12-03)

Branch `fix/recovery-qualification-20261203`, stacked on `68fb78d7` (bug-hunt R2 fixes, from #832 head `c7621908`).
Scope: spec 18 ([requirement 3q](../specs/18-stealth-keypair-export.md), [formats](../specs/18-stealth-keypair-export-formats.md),
[legacy keystore](../specs/18-seller-keystore-v1-format.md)). It covers encrypted export, verified backup, fresh-browser
import, stealth recovery and sole-copy protection.

This is a source-and-test inventory plus local runs. It is not an external audit and not release qualification. Exact-head
hosted CI, provenance and independent review (acceptance item 9) remain process gates.

## Status per acceptance criterion

Legend: COVERED, PARTIAL, GAP, EXTERNAL (needs real devices, wallets or browsers that CI does not have). "Unit" means
Vitest in `packages/ux-vault` or `apps/web`. "Node" means `node --test` under `scripts/recovery`. "e2e" means Playwright
`desktop` (Chromium only).

| # | Criterion | Status | Evidence | Remaining gap |
|---|---|---|---|---|
| 1 | Known EIP-5564 vector gives the exact key and EIP-55 address | COVERED | unit `packages/ux-vault/src/stealth-export-portable.test.ts` ("derives each announcement…"); node `scripts/recovery/stealth-export-recover.test.mjs` | none |
| 2 | Single encrypted keypair export/import across new browser sessions; wrong passphrase, tampering, wrong chain or scheme, and malformed files fail closed | COVERED (after this branch) | e2e `apps/web/e2e/individual-stealth-export.spec.ts` (export and verify); **new** e2e `apps/web/e2e/stealth-single-recovery.spec.ts`: a scope `single` file opens in a brand-new context with empty storage and only the app origin reachable. In that context all 10 committed invalid vectors and 4 malformed files are refused with no key shown. Unit `stealth-export-portable.test.ts`; `apps/web/src/lib/paymentKeyExport.recovery.test.ts` | Wrong chain: by design the recovery panel opens any chain (`StealthExportRecovery.tsx` passes no `expectedChainId`; formats §4 says an importer *may* require one). The `expectedChainId` refusal is unit-tested only |
| 3 | Raw 32-byte key works with an independent EVM wallet tool on a local test chain | COVERED (anvil-gated) | node `scripts/recovery/raw-key-anvil.test.mjs` ("K04 raw key interop with Foundry cast on anvil"), mandatory in CI with `REQUIRE_ANVIL=1` | Only Foundry `cast`; no GUI wallet (EXTERNAL) |
| 4 | Public-only export holds no secrets; encrypted files never expose them | COVERED | unit `stealth-export-portable.test.ts`; e2e leak recorder in `individual-stealth-export.spec.ts`, `stealth-archive-recovery.spec.ts`, and now `stealth-single-recovery.spec.ts` | none |
| 5 | Bulk archive: ordering, duplicates, schema, bounds, atomic import | COVERED (unit) | `stealth-export-portable.test.ts`, `paymentKeyExport.recovery.test.ts` | e2e uses one payment only (low risk: the browser calls the same codec) |
| 6 | Master backup recovers historic addresses, including one left out of the payment archive | COVERED (unit and node) | `stealth-export-portable.test.ts`, `paymentKeyExport.recovery.test.ts`, `stealth-export-recover.test.mjs`, `seller-keystore-recover.test.mjs` | e2e loads master keys in a fresh context (`stealth-archive-recovery.spec.ts`) but does not rescan |
| 7 | No secret in fetch, analytics, URL, log, storage or clipboard; downloads need deliberate gestures; a locked vault refuses | COVERED (after this branch) | e2e leak recorders and download counters; unit lock refusal for master and archive (`paymentKeyExport.recovery.test.ts`, #689); **new** unit test: the single encrypted keypair and the raw key are refused while idle-suspended, and neither is sealed or formatted | No e2e performs the lock and then attempts an export (unit coverage on the same functions) |
| 8 | Chromium plus Firefox/WebKit where supported; mobile download/import recorded; offline recovery proof | PARTIAL / EXTERNAL | offline proof: node `stealth-export-recover.test.mjs`; unit `paymentKeyExport.interop.test.ts` | No stealth export spec runs on Firefox or WebKit. `playwright.mobile.config.ts` includes only devices, flows, QR camera and browser checks. Mobile download/import evidence: EXTERNAL |
| 9 | Exact-head CI, provenance, independent review | EXTERNAL (process) | none | Lead and owner gates |

Formats §3–§8 (envelope, KDF bounds, AAD domain separation, raw text, lifecycle, vectors and independent reader) and
legacy keystore §5, §7 and §8 are COVERED by unit, property and node tests (`stealth-export-portable*.test.ts`,
`scripts/recovery/*.test.mjs`, the seeded keystore fuzz).

## Status per recovery area

| Area | Status | Notes |
|---|---|---|
| Encrypted export | COVERED | All formats, unit and Chromium e2e |
| Verified backup | PARTIAL | Single, archive and keystore are verified in e2e. The **master** file's saved-file check is unit-only (`StealthExportRecovery.test.tsx`) |
| Fresh-browser import | COVERED (after this branch) | Archive and master (`stealth-archive-recovery.spec.ts`) and now a single file with refusals (`stealth-single-recovery.spec.ts`); Chromium only |
| Stealth recovery from master keys | COVERED (unit and node) | No browser rescan of the omitted address |
| Sole-copy protection | COVERED for locks; PARTIAL for wipes | Idle lock keeps unbacked keys (unit `App.test.tsx`, `session.idleLock.test.ts`; e2e `idle-session.spec.ts`). Manual wipe and vault delete are gated by an explicit confirmation, not blocked (`views/SellerKeys.test.tsx` C-R4). Spec 18 does not say whether a hard block is required: **owner question** |

## Related fixes on this branch

- `0b23035a`: PBKDF2 pre-authentication ceiling. A forged backup or vault header could ask for 10,000,000 iterations (about
  1.7 s here, longer on phones) before authentication. `MAX_ITERATIONS` is now 1,000,000. Every writer since the first
  merged one (`ca30bf82`, PR #24) uses 600,000, and `checkPolicy` keeps writers at or below the ceiling. A real backup
  written by the `ca30bf82` writer is committed as `packages/ux-vault/src/fixtures/backup-ca30bf82-pr24.txt` and still
  opens. KDF input is unchanged.
- `6943b278`: R2-9 follow-up. A manual link to an unregistered digest is no longer blocked by an expired invoice that
  another payment already holds.

## Remaining gaps, ranked

1. Firefox and WebKit runs of the stealth export specs (add them to a browser matrix; not available in this container).
2. Mobile download and import acceptance on real devices (EXTERNAL).
3. Browser saved-file verification of the master backup.
4. A browser rescan proving master-key recovery of an address left out of the archive.
5. An e2e lock-then-export attempt.
6. A multi-payment archive with duplicates in e2e.
7. Owner decision: should a manual wipe or vault delete of a sole, unverified key copy be blocked rather than confirmed?
8. GUI wallet raw-key interop (EXTERNAL).
