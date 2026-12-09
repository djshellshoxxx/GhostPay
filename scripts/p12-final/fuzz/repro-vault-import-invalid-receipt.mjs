#!/usr/bin/env node
// Minimal reproduction (finding, not fixed here): an authenticated reconciliation backup carrying an archived receipt
// with an INVALID signature is accepted by previewImport/activateImport (validateArchivedReceipt checks payload shape
// only), after which exportReceipts() throws SignedReceiptError EXPORT_INVALID (a non-portable error) on every call.
// Expected: import rejected with a PortableVaultError (e.g. error.reconciliationVault.invalidArchivedReceipt),
// or the invalid entry skipped. Actual: import accepted; exportReceipts throws.
// Owner of the code path: packages/ux-vault/src/reconciliation-portable.ts validateArchivedReceipt (#873 receipt hunks).
import { distPath, importDist } from '../lib/harness.mjs';
import { Rng, syntheticKey } from '../lib/prng.mjs';
import { MemoryCasStore, makeArchivedReceipt, makeScope, scopeKey, sealText } from '../lib/vaultfix.mjs';

const dist = await importDist(distPath('packages/ux-vault/dist/portable.js'));
const inv = await importDist(distPath('packages/invoice-schema/dist/index.js'));
const api = dist.createReconciliationApi();
const rng = new Rng(20261209, 'repro');
const key = syntheticKey(1, 'vault'); const signKey = syntheticKey(1, 'sign');
const scope = makeScope(rng, 8453);
const good = makeArchivedReceipt(rng.child('a'), scope, (p, k) => inv.signReceipt(p, k), signKey);
const other = makeArchivedReceipt(rng.child('b'), scope, (p, k) => inv.signReceipt(p, k), signKey);
const forged = { ...good, receipt: { ...good.receipt, signature: other.receipt.signature } }; // payload of A, signature of B
console.log('verifyReceipt(forged) =', inv.verifyReceipt(forged.receipt));
const doc = { version: 3, records: [], invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [], receipts: [forged] };
const backup = await sealText(JSON.stringify(doc), scope, key, rng.child('seal'));
const store = new MemoryCasStore();
const vault = new api.ReconciliationVault(store, scope, () => undefined, () => 1_800_000_000_000);
await vault.unlock(Uint8Array.from(key));
// direct archive path correctly refuses:
try { await vault.archiveReceipt(forged.receipt); console.log('archiveReceipt: ACCEPTED (unexpected)'); } catch (e) { console.log('archiveReceipt rejects:', e.code); }
let accepted = false;
try { const p = await vault.previewImport(backup); await vault.activateImport(p); accepted = true; console.log('import: ACCEPTED, stored receipts =', (await vault.readState()).receipts.length); } catch (e) { console.log('import rejects:', e.code); }
try { await vault.exportReceipts(); console.log('exportReceipts ok'); } catch (e) { console.log(`exportReceipts throws ${e.name}/${e.code} (portable error: ${e instanceof dist.PortableVaultError})`); }
console.log('store key', scopeKey(scope).slice(0, 12), 'present =', store.data.has(scopeKey(scope)));
process.exitCode = accepted ? 1 : 0;
