# R2: durable seller receipt history, backup and restore (GP-P12-FINAL / M5)

Independent, read-only review. AI-assisted, not a professional audit. The reviewer did not write the code. No source file,
branch or worktree was edited; only this report was written.

## 1. Scope and refs

| Ref | Commit | Used as |
|---|---|---|
| main | `origin/main` be9367ba | `packages/ux-vault/src/reconciliation-portable.ts` (RP) is byte-identical at HEAD (6f205420, PR #903) and origin/main; built `packages/ux-vault/dist` has no `assertImportedReceipts` (main code) |
| #873 | `origin/p12-durable-receipts` 080d22b3 | built copy `.p12f-wt/873`; dist contains `assertImportedReceipts`/`receiptPayment` |
| #898 | `origin/feat/c10-signed-receipt-qualification-20261208` 1c2d56f4 | read only, for `verifyReceipt`/`receiptJson` interplay |

- `apps/web/src/lib/reconciliationVault.ts` (RV, IndexedDB CAS adapter), `ReceiptPanel.tsx`, `ReconciliationLedger.tsx`,
  `session.ts`, `keyVault.ts` and `packages/invoice-schema` are identical between main and #873 (`git diff --stat` empty).
  #873 changes RP (+47/-8) and adds tests/e2e/docs only.
- The #873 worktree's `apps/web/vite.config.ts:51-53` aliases `@ghostpay/ux-vault/portable` and `@ghostpay/invoice-schema`
  to the worktree sources, so web tests run there exercise #873 code (not main's dist through the root `node_modules`).
- `keyVault.ts` only imports `isClosedConnection`/`isQuotaError` from RV; vault gating is through `session.ts`.

Runs (2026-12-09, this reviewer):

| Command | Result |
|---|---|
| `.p12f-wt/873/packages/ux-vault`: `npx vitest run src/reconciliation-receipts{,.fuzz,.stress}.test.ts --coverage=false` | 3 files, 30/30 pass |
| `.p12f-wt/873/apps/web`: `npx vitest run src/lib/reconciliationVault{.idb,,.invoices}.test.ts src/components/ReceiptPanel.archive.durability.test.tsx --coverage=false` | 4 files, 74/74 pass |
| same dir: `ReceiptPanel.archive{,.regeneration}.test.tsx ReconciliationLedger{,.revocation}.test.tsx` | 4 files, 27/27 pass |
| #873 `apps/web/e2e/receipt-archive-durability.spec.ts`, real Chromium (`/opt/pw-browsers/chromium` = build 1243, `--no-sandbox`), scratch config without webServer (the spec routes its own harness page) | 5/5 pass (restart persistence, ciphertext at rest, two-tab contention, fresh-profile restore, injected quota abort, ephemeral profile) |
| main `packages/ux-vault`: `npx vitest run src/reconciliation-import.p12f.test.ts --coverage=false` | 36/36 pass |
| Probe `scratchpad/probe/r2-probe.mjs` against main dist and #873 dist (full source in Appendix A) | outputs in section 3 |
| Probe `scratchpad/probe/r2-tombstone.mjs` against both dists (Appendix B) | outputs in R2-02 |

Not covered: Firefox/WebKit, real quota pressure (the e2e injects an abort through a patched `IDBObjectStore.put`), storage
eviction, power loss (durability hint, P12F-008), CLI file-store atomicity.

## 2. Requirement trace

RP lines: `main:` = be9367ba, `873:` = 080d22b3. "Tests real?" = whether tests exercise the property without mocking it away.

| # | Requirement | Production implementation | Reachable path | Tests real? | Result |
|---|---|---|---|---|---|
| 1 | No "archived" before commit | `ReceiptPanel.tsx:215-246` sets `done` only after `vault.archiveReceipt` resolves; RP `change()` resolves only after CAS `true` (873:875-898); RV CAS resolves on `tx.oncomplete` (RV:182), never on request success | Scan -> Receipt panel -> Archive | yes: e2e real IDB; unit (memory CAS); M4 lost-ack | holds. Sign/display before archive is opt-in by design (P12F-007). Relaxed durability (P12F-008) unchanged |
| 2 | CAS: no lost update, no ABA | exact previous-ciphertext compare and put in one `readwrite` transaction (RV:144-188); every write re-encrypts with fresh 32-byte salt and 12-byte IV (873:845-851), so a ciphertext never recurs; no path writes stored text back verbatim; `revision`/session counters are monotonic | two tabs, Ledger + ReceiptPanel handles in one tab | yes: e2e two tabs; probe E1/E2 | holds. Bounded 4 retries: with 8 lock-step writers 4 of 8 distinct archives are refused with "changed in another tab" (fail-closed, residual) |
| 3 | Crash / interrupted write | IDB transaction atomicity; partial state impossible; #873 makes a re-archive of an already durable receipt a no-write no-op (873:1219, `skipUnchanged`) | tab crash, lost ack | yes (M4 `throw-after-commit`; #873 unit) | holds. Post-commit guard failure reports an error for a durable write (documented in ADR-0026 "Lock, session change") |
| 4 | Quota handling | `write.onerror`/`tx.error` QuotaExceededError -> `encryptedReconciliationStorageIsFull`, else "did not commit" (RV:170-186); size cap before put (RV:150) | full origin storage | partly: fake IDB unit (`reconciliationVault.idb.test.ts:116`), e2e injected abort | holds; real quota untested |
| 5 | Corruption detection | AES-GCM 128-bit tag, AAD = header incl. scope (873:799-832); strict `validateDocument` (873:508-584); oversize/non-string stored value aborts read (RV:132-140) | tampered or truncated IDB value | yes (#873 `reconciliation-receipts.test.ts:171,185`; M4 15 cases) | holds; a corrupt scope blocks all use (P12F-009) |
| 6 | Sole-copy preservation | import is additive (873:685-731); capacity refusal is whole (873:1370); deletes need explicit confirm | restore | yes | holds, except R2-03 (whole backup refused for one pre-#873 invalid receipt) and P12F-010 (no receipt tombstones) |
| 7 | Migration / backward compatibility | v1/v2/v3 documents accepted (873:508-584); duplicates rejected by signature only (873:573), so legacy two-receipt pairs open; backup receipts are not compared with each other (873:715-719) | old vault, old backup | yes (#873 test :109, :262); probe C1-C3 | holds: pair restores whole into a fresh profile (C1: 2, skipped 0); into a profile holding a third receipt for the payment both are skipped (C2: skipped 2); third archive into a local pair refused, re-archive is no-op (C3) |
| 8 | Session/account binding across awaits | vault `sessionGuard` = `keyHolderGuard(holder, sessionRevision)` (session.ts:436-456) + vault `revision`; guard runs before and after every await (873:754-898) and inside the IDB transaction before and after `put` (RV:152-169); ReceiptPanel creates the vault synchronously at click with the clicked session (`ReceiptPanel.tsx:218-229`, RV:205-220); Ledger `run()` compares session identity and resets on session/app lock (`ReconciliationLedger.tsx:245-281,311-366`) | lock, idle suspend, key replacement mid-operation | yes (#873 unit :140,:149; stress "lock races"; M4 sweep) | holds. Probe F1-F3: session flip before CAS, between preview and activation, and before export: nothing written, export refused |
| 9 | Import authentication (P12F-001 fix) | #873 `assertImportedReceipts` = `verifyReceipt` on every backup receipt (873:441-444), called in preview (873:1339) and again in activation (873:1362), both before any `change()`; `verifyReceipt` enforces 66-hex lowercase on-curve signer, 128-hex lowercase signature, `lowS: true` (`invoice-schema/src/receipts.ts`) | encrypted backup import (web Ledger, CLI `reconcile import`, `backup-data.ts:107`) | yes (#873 test :220 forged/altered/high-s; e2e restore) | fixed for new imports. Probe B1: forged and high-s rejected at preview, store byte-identical even with a valid receipt and a record in the same backup (all-or-nothing). Main accepts both, then `exportReceipts` fails EXPORT_INVALID. Residual R2-03 |
| 10 | Signer relationship | self-certifying only (signature under embedded key); no binding to the session signer, by design: recovery and hex import install a new signing key for the same vault scope (L4-F7 refuted at M0) | import | yes | correct as designed; UI does not label older/foreign signers (residual) |
| 11 | R6 signer scoping | `receiptPayment = signer:txHash:stealthAddress:asset` (873:434-435); archive refuses a second receipt for a payment (873:1221); import keeps local (873:716-719) | archive, import | yes (#873 test :297 foreign cannot block; probe E1: 8 concurrent same-payment archives -> 1 stored, 7 `duplicateArchivedReceipt`) | holds per signer; across a signing-key rotation a second receipt is accepted (R2-04) |
| 12 | Preview/consent binding (P12F-006) | preview computed on one snapshot (873:1336-1355); activation re-merges inside CAS (873:1363-1375); only `saturated` (vs `preview.readOnly`) and capacity are fail-closed | two tabs; reorg handled while preview is open; Ledger refresh keeps the preview (`ReconciliationLedger.tsx:282-310`) | no test asserts refusal | defect confirmed; severity low (R2-01) |
| 13 | Imported reorg history is disclosed | preview counts only records it changes now (873:1347); imported tombstones and cutoff are merged unconditionally (873:686-694, 720) | crafted backup | no | gap (R2-02) |
| 14 | Activation-time receipt re-check | 873:1362 runs on the same staged text a successful preview already verified (WeakMap keyed by the preview, same revision) | unreachable defence in depth | no test can fail if removed | info only; keep |

## 3. Probe outputs (Appendix A), main vs #873

| Probe | main | #873 |
|---|---|---|
| A1 preview N, reorg in other handle, activate | N=0, activation ok, imported record `invalidated-after-reorg` (M=1), not tombstoned | identical |
| A2 serial order (reorg, fresh preview, activate) | fresh N=1; final state equals A1 | identical |
| A3 later live save of the same inclusion | revives to `verified-at-scan` | identical |
| A4 backup receipt R_b previewed; other handle archives R_l for the same payment; activate | 2 receipts stored (no payment dedupe) | `receiptSkippedCount`=0 at preview, activation ok, R_b silently not added |
| B0 `verifyReceipt(good, forged, highS)` | [true,false,false] | same |
| B1 backup {valid receipt, record, forged or high-s receipt} | preview and activation accept; `exportReceipts` -> EXPORT_INVALID | preview `invalidArchivedReceipt`; store byte-identical; export ok |
| B2 valid foreign-signer receipt in backup | archived, exported | archived, exported (by design) |
| B3 vault already holding a forged receipt (as admitted on main) -> `exportEncrypted` -> restore into fresh profile | accepted | preview `invalidArchivedReceipt` (whole backup incl. its record refused); accepted after `removeReceipt(forged)` on the source |
| C1/C2/C3 legacy pairs | 2 / 3 / third accepted | 2 (skipped 0) / 1 (skipped 2) / third refused, re-archive no-op |
| D1 same payment, receipt from a rotated signing key | 2 receipts | 2 receipts |
| E1 8 concurrent archives, one payment, distinct signatures | 4 stored, 4 contention errors | 1 stored, 7 `duplicateArchivedReceipt` |
| E2 8 concurrent archives, distinct payments | 4 stored = 4 fulfilled, 4 contention errors | same |
| F1/F2/F3 session flip before CAS / before activation / before export | refused, store unchanged | same |

## 4. Findings

Severity scale of the mission ledger. CONFIRMED = reproduced by a probe at the ref. Owner suggestions follow the ledger.

| ID | Severity | Verdict | Location | Scenario (input -> wrong outcome) | Suggested fix | Owner |
|---|---|---|---|---|---|---|
| R2-01 (P12F-006, adjudication + new evidence) | low (agree with M0 verifier; not medium) | CONFIRMED main and #873 | main RP:1304-1342 (count 1314, re-merge 1330); 873 RP:1336-1377 (counts 1347, 1350; re-merge 1365); `ReconciliationLedger.tsx:282-310` (refresh keeps `preview`) | Tab A previews backup B (N=0 invalidated); tab B handles a confirmed reorg (`invalidateFrom(100n)`); A activates the same preview -> M=1 imported record stored `invalidated-after-reorg` (A1). New: on #873 the added `receiptSkippedCount` is stale the same way: preview 0, a concurrent archive of a different receipt for the same payment, activation drops the backup receipt (A4). Severity rationale: the result is linearizable and equals the serial order "concurrent change, fresh preview, activate" (A2), so no state arises that a fresh preview would not have produced; every divergence is conservative (more invalidated, more skipped, never more added: record/invoice/receipt counts are static upper bounds); the invalidation has no tombstone and a live rescan revives it (A3); imported history never feeds matching or payment evidence; the one irreversible effect, read-only saturation, is already fail-closed (873:1366). The defect is consent accuracy only | Recompute the full preview (invalidatedCount, receiptSkippedCount, readOnly) inside the `change()` update callback from the exact snapshot the CAS is conditioned on, and throw `theReconciliationSafetyStateChangedPreviewThisBackupAgainBefore` on any difference. A comparison outside the callback keeps the TOCTOU. Comparing `invalidatedCount` only (ledger "Next") misses A4. Second layer: Ledger refresh drops or re-runs the preview | #873 (engine); lead (Ledger) |
| R2-02 | low | CONFIRMED main and #873 | main RP:664,669 (tombstones merged and applied), 594 (`withSaved` refuses tombstoned id), 1002 (scan skips), 1297-1299 (`clearRecords` keeps tombstones), 1314 (preview counts current records only); 873 RP:686,691,616,1028,1329-1331,1347 | A crafted backup (any viewing-key holder can encrypt one; the backup has no other authentication, as #873's own comment at 873:437-440 says for receipts) holding only `tombstones: [id of a real, not yet imported payment]` previews as `{recordCount:0, invalidatedCount:0, readOnly:false}`; after activation a live verified save of that payment is refused forever with `thisHistoricalObservationWasInvalidatedByAReorg`, also after "Delete encrypted observations"; only clearing site data (which also deletes receipts and records) undoes it. Same class: an imported cutoff `{invalidatedFrom:"0", invalidatedAt:null}` lowers the local cutoff permanently (873:720) and is also invisible in the preview. Bookkeeping only: scan, sweep and receipt issuance do not read the ledger | Disclose in the preview the number of new tombstones and any cutoff change ("N reorg invalidations for observations not on this device; they will be refused if seen later"), ideally with an explicit acknowledgement. Rejecting record-less tombstones would break legitimate backups (`clearRecords` and `invalidateFrom` create them). Optionally a reviewed "reset reorg history" action. Test: crafted tombstone-only backup preview must report it | UNOWNED (vault design; adjacent to #873 import hardening) |
| R2-03 | info | CONFIRMED #873 (B3) | 873 RP:441-444, 1339, 1362; 873 RP:586 comment "signatures are verified when archived" is untrue for receipts admitted by main's import | A vault that holds a receipt admitted through main's unchecked import (P12F-001 precondition: a viewing-key holder's file) exports an encrypted backup. On #873 that backup cannot be restored at all: the preview fails `invalidArchivedReceipt` and its records and valid receipts are refused with it; the message does not say which entry. If the source device is gone the backup is effectively lost on #873 builds. The local vault keeps working but `exportReceipts` still fails EXPORT_INVALID (P12F-001 residue is not cleaned). Nothing is deployed, so only test vaults can be in this state | Either skip invalid backup receipts with a disclosed count (archived receipts are never payment evidence, so dropping them is safe) instead of refusing records too, or keep the refusal and name the offending entry; in either case let the local archive flag entries that fail `verifyReceipt` so the user can delete them. Fix the 586 comment | #873 |
| R2-04 | info | CONFIRMED main and #873 (D1) | 873 RP:434-435 (`receiptPayment` includes signer), 1213 doc comment "one authoritative receipt per payment", 1221 | After master recovery or hex import (new signing key for the same vault scope, `session.ts` install; L4-F7 verify), re-signing a receipt for a payment that already has an archived receipt archives a second "authoritative" receipt; together with P12F-003 the one-receipt-per-payment rule holds per signer only | State the per-signer scope in the doc comment and ADR-0026; if the owner wants one receipt per payment across rotations, key the archive conflict on `txHash:stealthAddress:asset` for local archives while keeping import conflicts signer-scoped (so a foreign import still cannot block) | #873 / lead (with P12F-003) |

No other finding met the bar. Checked and not reported: ABA on ciphertext (fresh salt/IV per write), lost update (all
mutations re-run on the CAS snapshot), cross-session writes or exports (F1-F3, guard inside the IDB transaction), high-s
or malformed signer keys on import (B0/B1), duplicate signatures in one document (873:573), capacity overflow on import
(whole refusal, 873:1370), IDB connection retry after a partial write (retry only when `transaction()` throws
`InvalidStateError`, before any request), preview reuse across lock/unlock or vault instances (WeakMap + revision).

## 5. Residual risks and remaining qualification

- Durability: no `durability: 'strict'` and no `navigator.storage.persist()` (P12F-008); a reported "Receipt archived" can
  still be lost to power loss or eviction. Not testable here.
- Contention: `change()` gives up after 4 CAS attempts; under 5+ concurrent writers some archives fail with "changed in
  another tab" (E2, both refs; the #873 e2e accepts this). Fail-closed, retry works.
- Quota: only an injected transaction abort is tested in a browser; Safari's commit-time quota path is unit-faked.
- Firefox and WebKit are unqualified for the archive e2e; this run used Chromium build 1243 (not Playwright's pinned 1248).
- `archiveReceipt` verifies the caller's object, then archives a second read of it (`{ ...receipt }`, 873:1216-1217). Not
  reachable from JSON or the panel (signReceipt output); after #898 merges, archive the verified snapshot instead.
- Tests that mock the property: `ReceiptPanel.archive.regeneration.test.tsx` mocks the vault and asserts that a second
  receipt for the same payment shows "Receipt archived"; the real #873 vault refuses it (known, P12F-003). The web
  durability unit test replaces IDB with a memory CAS; real IDB is covered only by the #873 e2e.
- Archive UI lists foreign or older-signer receipts as "Receipts you issued" without showing the signer (design per
  L4-F7; a label would help after key rotation).
- `receiptPayment` omits `logIndex`: two transfers of one asset to one stealth address in one transaction can hold only
  one receipt. Edge case.
- Known and unchanged: P12F-003, -007, -009, -010, -011 (UI still ignores `receiptSkippedCount`), -015.
- Remaining qualification for #873: rebase on current main, full CI, the e2e in the CI lane, and the R2-01 fix with a
  red-first test (both counts) before merge.

## 6. Verdict

#873's receipt-archive changes are sound and fix P12F-001 for new imports: every backup receipt is verified with low-s
before any write, in preview and activation, all-or-nothing; signer scoping stops a foreign import from blocking the
seller; legacy two-receipt vaults and backups still open and restore; CAS, crash, quota and session binding hold on both
refs, and the real-Chromium e2e passes. Adjudication: P12F-006 stays **low** (linearizable, conservative-only divergence,
recoverable, saturation already fail-closed); #873 adds a second stale count (A4) that the fix must also cover. New: one
low (R2-02, undisclosed imported tombstones and cutoff), two info (R2-03, R2-04). Nothing found blocks merging #873;
R2-01 should be fixed in #873 or immediately after it, with the Ledger layer from the lead.

## Appendix A: `r2-probe.mjs` (scratch; run `node r2-probe.mjs <ux-vault dist dir> <label>`)

```js
// R2 independent probe (read-only). Usage: node r2-probe.mjs <ux-vault dist dir> <label>
// Synthetic keys and data only. Imports built dist; writes nothing to the repository.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const [, , vaultDist, label] = process.argv;
const { createReconciliationApi } = await import(pathToFileURL(`${vaultDist}/reconciliation-portable.js`).href);
const schema = await import(pathToFileURL('/home/user/GhostPay/packages/invoice-schema/dist/index.js').href);
const { signReceipt, verifyReceipt } = schema;

const api = createReconciliationApi();
const scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
const KEY_FILL = 7;
const NOW = 1_800_000_000_000;
const storeKey = `${scope.sellerKeyId}:${scope.chainId}`;
const k1 = new Uint8Array(32).fill(9);
const k2 = new Uint8Array(32).fill(11);
const N_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const log = (name, value) => console.log(`[${label}] ${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);

class CasStore {
  data = new Map(); commits = 0; beforeSwap; yieldBeforeSwap = false;
  read(key) { return Promise.resolve(this.data.get(key) ?? null); }
  async compareAndSwap(key, expected, next, guard) {
    if (this.yieldBeforeSwap) await new Promise((r) => setImmediate(r));
    const hook = this.beforeSwap; this.beforeSwap = undefined;
    if (hook) await hook();
    guard();
    if ((this.data.get(key) ?? null) !== expected) return false;
    this.data.set(key, next); this.commits++;
    return true;
  }
}
async function openVault(store, guard = () => undefined) {
  const v = new api.ReconciliationVault(store, scope, guard, () => NOW);
  await v.unlock(new Uint8Array(32).fill(KEY_FILL));
  return v;
}
const hex64 = (n) => `0x${n.toString(16).padStart(64, '0')}`;
function recordAt(n) {
  const transactionHash = hex64(0x1000 + n), blockHash = hex64(0x2000 + n);
  const stealthAddress = `0x${(0xd000 + n).toString(16).padStart(40, '0')}`;
  return { version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId, transactionHash, blockHash, blockNumber: String(100 + n),
    stealthAddress, logIndex: 4, asset: 'native', amountMinorUnits: '42', viewTagMatched: true, recordedAt: NOW - 1_000_000 + n,
    evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${stealthAddress}:${blockHash}:4` };
}
function receiptFor(payment, issuedAt = 1_700_000_000, key = k1) {
  return signReceipt({ invoiceDigest: hex64(0xb0000 + payment), chainId: scope.chainId, txHash: hex64(0x10000 + payment),
    stealthAddress: `0x${(0xd000 + payment).toString(16).padStart(40, '0')}`, asset: 'native', amountMinorUnits: String(1000 + payment), issuedAt }, key);
}
function aesKey(header) {
  return Buffer.from(hkdfSync('sha256', Buffer.alloc(32, KEY_FILL), Buffer.from(header.salt, 'hex'),
    `GhostPay/reconciliation/v1/aes-gcm|${header.sellerKeyId}:${header.chainId}`, 32));
}
function encryptBody(body) {
  const header = { format: 'ghostpay-reconciliation', version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId,
    salt: randomBytes(32).toString('hex'), iv: randomBytes(12).toString('hex') };
  const c = createCipheriv('aes-256-gcm', aesKey(header), Buffer.from(header.iv, 'hex'));
  c.setAAD(Buffer.from(JSON.stringify(header)));
  const ct = Buffer.concat([c.update(JSON.stringify(body)), c.final(), c.getAuthTag()]);
  return JSON.stringify({ ...header, ciphertext: ct.toString('hex') });
}
function decryptText(text) {
  const { ciphertext, ...header } = JSON.parse(text);
  const raw = Buffer.from(ciphertext, 'hex');
  const d = createDecipheriv('aes-256-gcm', aesKey(header), Buffer.from(header.iv, 'hex'));
  d.setAAD(Buffer.from(JSON.stringify(header)));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString('utf8'));
}
const doc = (o = {}) => ({ version: 3, records: [], invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [], receipts: [], ...o });
const entry = (receipt) => ({ receipt, archivedAt: NOW });
async function backupOf(records, receipts = []) {
  const v = await openVault(new CasStore());
  for (const r of records) await v.save(r);
  for (const r of receipts) await v.archiveReceipt(r, NOW);
  return v.exportEncrypted();
}
const errKey = (e) => e?.descriptor?.key ?? e?.message ?? String(e);
async function attempt(fn) { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: errKey(e) }; } }
const status = async (v, id) => (await v.read()).find((r) => r.id === id)?.evidenceStatus;

// A. P12F-006
{
  const store = new CasStore();
  const a = await openVault(store); const b = await openVault(store);
  await a.save(recordAt(1));
  const backup = await backupOf([recordAt(3)]);
  const preview = await a.previewImport(backup);
  await b.invalidateFrom(100n, [], () => Promise.resolve(`0x${'9'.repeat(64)}`));
  const act = await attempt(() => a.activateImport(preview));
  const inner = decryptText(store.data.get(storeKey));
  log('A1 race: preview.invalidatedCount (N)', preview.invalidatedCount);
  log('A1 race: activation result', act);
  log('A1 race: imported record status after activation', await status(a, recordAt(3).id));
  log('A1 race: imported record tombstoned?', inner.tombstones.includes(recordAt(3).id));
  const s2 = new CasStore(); const c = await openVault(s2);
  await c.save(recordAt(1));
  await c.invalidateFrom(100n, [], () => Promise.resolve(`0x${'9'.repeat(64)}`));
  const p2 = await c.previewImport(backup);
  await c.activateImport(p2);
  const key = async (v) => JSON.stringify((await v.read()).map((r) => `${r.id}|${r.evidenceStatus}|${r.provenance}`).sort());
  log('A2 serial: fresh preview.invalidatedCount', p2.invalidatedCount);
  log('A2 race final state == serial final state', (await key(a)) === (await key(c)));
  const revive = await attempt(() => a.save({ ...recordAt(3), recordedAt: NOW }));
  log('A3 rescan save of same inclusion', revive.ok ? 'ok' : revive.error);
  log('A3 status after rescan', await status(a, recordAt(3).id));
  const s3 = new CasStore(); const d = await openVault(s3); const e = await openVault(s3);
  const rb = receiptFor(7, 1_700_000_000), rl = receiptFor(7, 1_700_000_500);
  const p3 = await d.previewImport(await backupOf([], [rb]));
  await e.archiveReceipt(rl);
  const act3 = await attempt(() => d.activateImport(p3));
  const sigs = (await d.readState()).receipts.map((r) => r.receipt.signature);
  log('A4 preview.receiptSkippedCount (undefined on main)', p3.receiptSkippedCount ?? null);
  log('A4 activation', act3.ok ? 'ok' : act3.error);
  log('A4 backup receipt archived after activation', sigs.includes(rb.signature));
  log('A4 receipts for that payment after activation', sigs.length);
}

// B. P12F-001 / assertImportedReceipts
{
  const good = receiptFor(1);
  const forged = { ...receiptFor(2), signature: 'ab'.repeat(64) };
  const s = BigInt(`0x${good.signature.slice(64)}`);
  const highS = { ...good, signature: good.signature.slice(0, 64) + (N_ORDER - s).toString(16).padStart(64, '0') };
  log('B0 verifyReceipt(good, forged, highS)', [verifyReceipt(good), verifyReceipt(forged), verifyReceipt(highS)]);
  for (const [name, bad] of [['forged', forged], ['high-s', highS]]) {
    const store = new CasStore(); const v = await openVault(store);
    await v.save(recordAt(1));
    const before = store.data.get(storeKey);
    const backup = encryptBody(doc({ receipts: [entry(receiptFor(9)), entry(bad)], records: [{ ...recordAt(5), provenance: 'live-scan' }] }));
    const pv = await attempt(() => v.previewImport(backup));
    let act = { ok: false, error: 'no preview' };
    if (pv.ok) act = await attempt(() => v.activateImport(pv.value));
    const exp = await attempt(() => v.exportReceipts());
    log(`B1 ${name}: preview`, pv.ok ? 'accepted' : pv.error);
    log(`B1 ${name}: activation`, act.ok ? 'accepted' : act.error);
    log(`B1 ${name}: store unchanged (no write)`, store.data.get(storeKey) === before);
    log(`B1 ${name}: exportReceipts afterwards`, exp.ok ? 'ok' : exp.error);
  }
  {
    const v = await openVault(new CasStore());
    const foreign = receiptFor(3, 1_700_000_000, k2);
    await v.activateImport(await v.previewImport(await backupOf([], [foreign])));
    const exp = await attempt(() => v.exportReceipts());
    log('B2 foreign-signer receipt archived via import', (await v.readState()).receipts.some((r) => r.receipt.signature === foreign.signature));
    log('B2 exportReceipts includes foreign signer', exp.ok && exp.value.includes(foreign.signerPublicKey));
  }
  {
    const legacy = new CasStore();
    legacy.data.set(storeKey, encryptBody(doc({ records: [{ ...recordAt(4), provenance: 'live-scan' }], receipts: [entry(receiptFor(1)), entry(forged)] })));
    const v = await openVault(legacy);
    const rs = await attempt(() => v.readState());
    const exp = await attempt(() => v.exportReceipts());
    const backup = await v.exportEncrypted();
    const fresh = await openVault(new CasStore());
    const pv = await attempt(() => fresh.previewImport(backup));
    log('B3 legacy vault with forged receipt: readState', rs.ok ? `ok (${rs.value.receipts.length} receipts, ${rs.value.records.length} records)` : rs.error);
    log('B3 legacy vault: exportReceipts', exp.ok ? 'ok' : exp.error);
    log('B3 restore its encrypted backup into a fresh profile: preview', pv.ok ? `accepted (${pv.value.recordCount} records)` : pv.error);
    await v.removeReceipt(forged.signature);
    const pv2 = await attempt(async () => fresh.previewImport(await v.exportEncrypted()));
    log('B3 after removeReceipt(forged): preview', pv2.ok ? 'accepted' : pv2.error);
  }
}

// C. Legacy duplicate pairs
{
  const r1 = receiptFor(6, 1_700_000_000), r2 = receiptFor(6, 1_700_000_100), r3 = receiptFor(6, 1_700_000_200);
  const pairBackup = encryptBody(doc({ receipts: [entry(r1), entry(r2)] }));
  const fresh = await openVault(new CasStore());
  const p = await fresh.previewImport(pairBackup); await fresh.activateImport(p);
  log('C1 legacy pair into fresh profile: receipts restored', (await fresh.readState()).receipts.length);
  log('C1 receiptSkippedCount', p.receiptSkippedCount ?? null);
  const holding = await openVault(new CasStore()); await holding.archiveReceipt(r3);
  const p2 = await holding.previewImport(pairBackup); await holding.activateImport(p2);
  log('C2 legacy pair into profile with a third receipt for the payment: receipts', (await holding.readState()).receipts.length);
  log('C2 receiptSkippedCount', p2.receiptSkippedCount ?? null);
  const legacyStore = new CasStore(); legacyStore.data.set(storeKey, encryptBody(doc({ receipts: [entry(r1), entry(r2)] })));
  const lv = await openVault(legacyStore);
  log('C3 local legacy pair: re-archive r1', (await attempt(() => lv.archiveReceipt(r1))).ok ? 'ok (no-op)' : 'refused');
  const a3 = await attempt(() => lv.archiveReceipt(r3));
  log('C3 local legacy pair: archive a third receipt', a3.ok ? 'accepted' : a3.error);
}

// D. Signer rotation
{
  const v = await openVault(new CasStore());
  await v.archiveReceipt(receiptFor(8, 1_700_000_000, k1));
  const second = await attempt(() => v.archiveReceipt(receiptFor(8, 1_700_000_100, k2)));
  log('D1 same payment, receipt from a rotated signer key', second.ok ? `accepted (${(await v.readState()).receipts.length} receipts for one payment)` : second.error);
}

// E. Concurrency
{
  const store = new CasStore(); store.yieldBeforeSwap = true;
  const handles = await Promise.all(Array.from({ length: 8 }, () => openVault(store)));
  const same = await Promise.allSettled(handles.map((h, i) => h.archiveReceipt(receiptFor(20, 1_700_000_000 + i))));
  const r = (await handles[0].readState()).receipts.filter((x) => x.receipt.txHash === hex64(0x10000 + 20)).length;
  log('E1 8 concurrent archives, same payment: fulfilled/rejected', [same.filter((x) => x.status === 'fulfilled').length, same.filter((x) => x.status === 'rejected').length]);
  log('E1 receipts stored for that payment', r);
  log('E1 rejection reasons', [...new Set(same.filter((x) => x.status === 'rejected').map((x) => errKey(x.reason)))]);
  const store2 = new CasStore(); store2.yieldBeforeSwap = true;
  const hs = await Promise.all(Array.from({ length: 8 }, () => openVault(store2)));
  const distinct = await Promise.allSettled(hs.map((h, i) => h.archiveReceipt(receiptFor(30 + i))));
  const ok = distinct.filter((x) => x.status === 'fulfilled').length;
  log('E2 8 concurrent archives, distinct payments: fulfilled', ok);
  log('E2 stored == fulfilled', (await hs[0].readState()).receipts.length === ok);
  log('E2 rejection reasons', [...new Set(distinct.filter((x) => x.status === 'rejected').map((x) => errKey(x.reason)))]);
}

// F. Session binding across awaits
{
  let session = 'A';
  const store = new CasStore();
  const v = await openVault(store, () => { if (session !== 'A') throw new Error('stale session'); });
  await v.archiveReceipt(receiptFor(40));
  const before = store.data.get(storeKey);
  store.beforeSwap = () => { session = 'B'; };
  const r = await attempt(() => v.archiveReceipt(receiptFor(41)));
  log('F1 session changes before CAS: archive', r.ok ? 'reported success' : r.error);
  log('F1 store unchanged', store.data.get(storeKey) === before);
  session = 'A';
  const p = await v.previewImport(await backupOf([recordAt(9)]));
  session = 'B';
  const act = await attempt(() => v.activateImport(p));
  log('F2 session changes between preview and activation', act.ok ? 'activated' : act.error);
  log('F2 store unchanged', store.data.get(storeKey) === before);
  const exp = await attempt(() => v.exportEncrypted());
  log('F3 exportEncrypted after session change', exp.ok ? 'returned ciphertext' : exp.error);
}
```

## Appendix B: `r2-tombstone.mjs` (R2-02)

```js
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const [, , vaultDist, label] = process.argv;
const { createReconciliationApi } = await import(pathToFileURL(`${vaultDist}/reconciliation-portable.js`).href);
const api = createReconciliationApi();
const scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
const NOW = 1_800_000_000_000;
class CasStore { data = new Map(); read(k) { return Promise.resolve(this.data.get(k) ?? null); }
  async compareAndSwap(k, e, n, g) { g(); if ((this.data.get(k) ?? null) !== e) return false; this.data.set(k, n); return true; } }
const open = async (s) => { const v = new api.ReconciliationVault(s, scope, () => undefined, () => NOW); await v.unlock(new Uint8Array(32).fill(7)); return v; };
const hex64 = (n) => `0x${n.toString(16).padStart(64, '0')}`;
function recordAt(n) { const transactionHash = hex64(0x1000 + n), blockHash = hex64(0x2000 + n), stealthAddress = `0x${(0xd000 + n).toString(16).padStart(40, '0')}`;
  return { version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId, transactionHash, blockHash, blockNumber: String(100 + n), stealthAddress, logIndex: 4,
    asset: 'native', amountMinorUnits: '42', viewTagMatched: true, recordedAt: NOW, evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${stealthAddress}:${blockHash}:4` }; }
function encryptBody(body) { const header = { format: 'ghostpay-reconciliation', version: 1, ...scope, salt: randomBytes(32).toString('hex'), iv: randomBytes(12).toString('hex') };
  const key = Buffer.from(hkdfSync('sha256', Buffer.alloc(32, 7), Buffer.from(header.salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${scope.sellerKeyId}:${scope.chainId}`, 32));
  const c = createCipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'hex')); c.setAAD(Buffer.from(JSON.stringify(header)));
  return JSON.stringify({ ...header, ciphertext: Buffer.concat([c.update(JSON.stringify(body)), c.final(), c.getAuthTag()]).toString('hex') }); }
const target = recordAt(5);
const backup = encryptBody({ version: 3, records: [], invalidatedFrom: null, invalidatedAt: null, tombstones: [target.id], saturated: false, invoices: [], receipts: [] });
const v = await open(new CasStore());
const p = await v.previewImport(backup);
console.log(`[${label}] preview`, JSON.stringify(p));
await v.activateImport(p);
try { await v.save(target); console.log(`[${label}] later live save of the real observation: accepted`); }
catch (e) { console.log(`[${label}] later live save of the real observation: refused (${e.descriptor?.key ?? e.message})`); }
await v.clearRecords();
try { await v.save(target); console.log(`[${label}] after clearRecords: accepted`); }
catch (e) { console.log(`[${label}] after clearRecords: refused (${e.descriptor?.key ?? e.message})`); }
```

Output (2026-12-09):

```
[main] preview {"readOnly":false,"recordCount":0,"invalidatedCount":0,"invoiceCount":0,"receiptCount":0}
[main] later live save of the real observation: refused (error.reconciliationVault.thisHistoricalObservationWasInvalidatedByAReorg)
[main] after clearRecords: refused (error.reconciliationVault.thisHistoricalObservationWasInvalidatedByAReorg)
[873] preview {"readOnly":false,"recordCount":0,"invalidatedCount":0,"invoiceCount":0,"receiptCount":0,"receiptSkippedCount":0}
[873] later live save of the real observation: refused (error.reconciliationVault.thisHistoricalObservationWasInvalidatedByAReorg)
[873] after clearRecords: refused (error.reconciliationVault.thisHistoricalObservationWasInvalidatedByAReorg)
```

## Refute pass

Refute-first skeptic, 2026-12-09. Read-only on source; only this section was appended. Refs: main `be9367ba`, #873
`080d22b3` (built `.p12f-wt/873`), #831 `ee6db9dd`, #898 `1c2d56f4`. Neither #831 nor #898 changes
`reconciliation-portable.ts` or `ReconciliationLedger.tsx` (`git diff --stat` empty), so both findings exist there unchanged.
Every cited line was checked against `git show <ref>:<path>` and matches. Independent probe (written for this pass, not the
reviewer's): `/tmp/claude-0/s/751228320348/scratchpad/probe/skeptic.mjs`, run against main dist and #873 dist.

| ID | Verdict | Severity | Reason |
|---|---|---|---|
| R2-01 (P12F-006) | CONFIRMED | low (A1); A4 part info | **Refutation attempts failed.** The vault `revision` changes only on `lock`/`unlock` (873:760,777), not on writes, so a preview stays valid across any store change. Even a write through the **same handle** after the preview leaves it valid: probe A1b gives preview N=0, activation accepted, imported record `invalidated-after-reorg`, on both refs. The only fail-closed check inside the CAS callback is `merged.saturated && !preview.readOnly` (873:1366). This is reachable in **one tab**: `Scan.tsx:352` commits `invalidateFrom` through its own handle (`withReconciliation`) while `ReconciliationLedger` is mounted in the same view (`Scan.tsx:533`). The Ledger refresh (`:282-310`) applies the new state and keeps `preview`, and the activate button (`:644-651`) passes the stale object. The documented intent is an exact preview: comment 873:1342 and the test name at `reconciliationVault.test.ts:265`. **The low rating holds.** The final state equals the serial order. Divergence only adds invalidations, without tombstones, and a rescan revives them. Saturation is already refused. **A4 adjustment:** the stale `receiptSkippedCount` reproduces in the engine (preview 0, backup receipt not archived). The web preview never shows that field (`ReconciliationLedger.tsx:637-638` shows only records, invoices, receipts and invalidated), and the CLI calls preview and activate back to back (`reconcile.ts:223-225`). So A4 adds no user-visible consent error beyond P12F-011. The skipped receipt duplicates a local receipt for the same payment and signer, and the backup file is unchanged. The suggested fix stands: compare all counts inside the `change()` callback. |
| R2-02 | CONFIRMED (tombstone part); cutoff part REFUTED as a separate harm | low | **Tombstones.** The probe reproduces the finding on both refs. A tombstone-only backup previews as all zeros (UI text: "Activating would mark no observations invalid"; `ledger.import.meaning` only says "preserves known invalidation"). After activation, `save` of the real inclusion is refused, including after `clearRecords`. New evidence: the tombstone also travels in the victim's own later encrypted backup into a fresh profile (probe, both refs). So "clear site data" recovers only if no backup taken after the import is restored. `observeInvoicePayments` silently skips the tombstoned id (main :1002, 873:1028), so the invoice is never auto-credited, and a manual save shows a misleading "invalidated by a reorg". The tombstone binds the exact id, including `blockHash`: the same tx with another block hash saves normally (probe). The crafter must therefore know the canonical inclusion, which a viewing-key holder can scan. `validateDocument` only checks the scope prefix and length of a tombstone id (873:557-560). The precondition matches P12F-001: the backup is authenticated only by the viewing key (873:437-440, `reconciliationVault.ts:218` unlocks with `revealViewingKey()`), and the seller must import the file. Funds, scan and sweep are unaffected. Low is consistent with P12F-001. **Cutoff:** the crafted `{invalidatedFrom:"0", invalidatedAt:null}` is merged and does not show in its own preview. Its effects are not hidden, though. Live saves are unaffected (probe: accepted), because `covers` is used only in `mergeImport`. Existing imported-history records it invalidates are counted in that preview's `invalidatedCount`, and the invalidation it causes in a later import shows in that later preview (probe: 1). No tombstone is created, so a rescan revives. At most info. The fix should still include the cutoff in the preview disclosure. |
