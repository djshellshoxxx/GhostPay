#!/usr/bin/env node
// C2 vault-import: mutated reconciliation backups fed to previewImport/activateImport (ux-vault portable API).
// node scripts/p12-final/fuzz/c2-vault-import.mjs --seed 20261209 --runs 20000
import { distInfo, distPath, gitHead, importDist, runCampaign } from '../lib/harness.mjs';
import { clone, mutateTree, mutateText, stringifyWithRaw } from '../lib/jsonmut.mjs';
import { syntheticKey } from '../lib/prng.mjs';
import { MemoryCasStore, makeDocument, makeRecord, makeScope, openText, scopeKey, sealText } from '../lib/vaultfix.mjs';

const INVARIANTS = [
  'I1 a rejected preview/activate leaves the CAS store byte-identical (no write, no partial state)',
  'I2 an accepted import only adds records/invoices/receipts that came from the imported document and pass the module validators; every previously held record id survives',
  'I3 every thrown error is a PortableVaultError (never TypeError/RangeError/SyntaxError/SignedReceiptError)',
  'I4 an unauthenticated mutation (text/envelope/header/ciphertext/wrong key/scope) is never accepted unless the parsed envelope is semantically identical to the original',
  'I5 accepted import keeps merged state valid: unique ids, scope, <= caps, provenance of new records = imported-history, preview counts match imported document',
  'I6 every archived receipt in a post-import vault passes verifyReceipt (signature intact); exportReceipts never throws a non-portable error',
  'I2-liveness a valid-by-construction authenticated document (forged-valid: valid records, invoices, signed receipts, tombstones, within caps) must import (preview and activate succeed); a rejection is a failure, not a no-op',
];

const VAULT_DIST = process.env.P12F_VAULT_DIST ?? distPath('packages/ux-vault/dist/portable.js');
const dist = await importDist(VAULT_DIST);
const inv = await importDist(distPath('packages/invoice-schema/dist/index.js'));
const api = dist.createReconciliationApi();
const { PortableVaultError } = dist;

const canon = (v) => { try { return inv.canonicalize(v); } catch { return JSON.stringify(v); } };
const stable = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

await runCampaign({
  campaign: 'c2-vault-import',
  invariants: INVARIANTS,
  defaults: { runs: 20000, maxMs: 8 * 60 * 1000 },
  async body(ctx) {
    const rng = ctx.rng('main');
    const key = syntheticKey(ctx.seed, 'c2-vault-key');
    const otherKey = syntheticKey(ctx.seed, 'c2-other-key');
    const signKey = syntheticKey(ctx.seed, 'c2-sign-key');
    const scope = makeScope(rng.child('scope'), 8453);
    const otherScope = makeScope(rng.child('scope2'), 8453);
    const otherChain = { sellerKeyId: scope.sellerKeyId, chainId: 10 };
    const KEY = scopeKey(scope);
    const sign = (p, k) => inv.signReceipt(p, k);

    // Fixtures: two documents so merges overlap (shared record/invoice/receipt ids).
    const fr = rng.child('fixture');
    const importedDoc = makeDocument(fr.child('imp'), scope, { records: 4, invoices: 3, receipts: 3, signReceipt: sign, key: signKey, tombstones: 2, cutoff: true });
    const localDoc = makeDocument(fr.child('loc'), scope, { records: 3, invoices: 2, receipts: 2, signReceipt: sign, key: signKey, tombstones: 1 });
    // overlap: local also holds one imported record, invoice and receipt
    localDoc.records.push({ ...importedDoc.records[0] });
    localDoc.invoices.push({ ...importedDoc.invoices[0] });
    localDoc.receipts.push(clone(importedDoc.receipts[0]));
    const importedText = await sealText(JSON.stringify(importedDoc), scope, key, fr.child('s1'));
    const importedEnv = JSON.parse(importedText);
    const localText = await sealText(JSON.stringify(localDoc), scope, key, fr.child('s2'));
    const emptyDocText = await sealText(JSON.stringify({ version: 3, records: [], invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [], receipts: [] }), scope, key, fr.child('s3'));
    void emptyDocText;

    const newVault = async (storeText) => {
      const store = new MemoryCasStore();
      if (storeText !== null) store.data.set(KEY, storeText);
      const vault = new api.ReconciliationVault(store, scope, () => undefined, () => 1_800_000_000_000);
      await vault.unlock(Uint8Array.from(key));
      return { store, vault };
    };

    // Sanity (harness self-check): the unmutated fixture must import and merge.
    {
      const { store, vault } = await newVault(localText);
      const p = await vault.previewImport(importedText);
      await vault.activateImport(p);
      const after = JSON.parse(await openText(store.data.get(KEY), scope, key));
      if (after.receipts.length < 4 || after.invoices.length < 4) ctx.fail('HARNESS', `baseline import did not merge as expected: receipts=${after.receipts.length} invoices=${after.invoices.length}`);
      ctx.count('baseline-import-ok');
    }

    const typed = (e) => e instanceof PortableVaultError;
    const importedIds = new Set(importedDoc.records.map((r) => r.id));
    const origEnvCanon = canon(importedEnv);

    async function postChecks(i, store, beforeDoc, importedParsed, label, forged) {
      const afterText = store.data.get(KEY);
      const after = JSON.parse(await openText(afterText, scope, key));
      const ids = after.records.map((r) => r.id);
      if (new Set(ids).size !== ids.length) ctx.fail('I5', 'duplicate record ids after import', label, i);
      if (ids.length > api.MAX_RECONCILIATION_RECORDS) ctx.fail('I5', 'record cap exceeded', label, i);
      const beforeById = new Map(beforeDoc.records.map((r) => [r.id, r]));
      const impIds = new Set((importedParsed?.records ?? []).map((r) => r.id));
      for (const r of after.records) {
        const { provenance, ...rest } = r;
        try { api.validateReconciliationRecord(rest); } catch (e) { ctx.fail('I2', `stored record invalid after import: ${e?.name}`, r, i); }
        if (r.chainId !== scope.chainId || r.sellerKeyId !== scope.sellerKeyId) ctx.fail('I5', 'record with foreign scope stored', r, i);
        const prior = beforeById.get(r.id);
        if (prior === undefined) {
          if (!impIds.has(r.id)) ctx.fail('I2', 'record added that is not in the imported document', r, i);
          if (r.provenance !== 'imported-history') ctx.fail('I5', `new record provenance ${r.provenance}`, r, i);
        } else {
          const { evidenceStatus: a, ...pa } = prior; const { evidenceStatus: b, ...pb } = r;
          if (stable(pa) !== stable(pb)) ctx.fail('I2', 'existing record content changed by import', { prior, r }, i);
          if (a === 'invalidated-after-reorg' && b !== a) ctx.fail('I2', 'invalidated record revived by import', r, i);
        }
      }
      for (const id of beforeById.keys()) if (!ids.includes(id)) ctx.fail('I2', 'previously held record lost by import', id, i);
      const bInv = new Set(beforeDoc.invoices.map((x) => x.invoiceDigest)); const iInv = new Set((importedParsed?.invoices ?? []).map((x) => x.invoiceDigest));
      for (const x of after.invoices) {
        try { api.validateRegisteredInvoice(x); } catch (e) { ctx.fail('I2', `stored invoice invalid: ${e?.name}`, x, i); }
        if (!bInv.has(x.invoiceDigest) && !iInv.has(x.invoiceDigest)) ctx.fail('I2', 'invoice added that is not in imported doc', x, i);
        if (x.chainId !== scope.chainId) ctx.fail('I5', 'foreign-chain invoice stored', x, i);
      }
      if (new Set(after.invoices.map((x) => x.invoiceDigest)).size !== after.invoices.length || new Set(after.invoices.map((x) => x.nonce)).size !== after.invoices.length) ctx.fail('I5', 'duplicate invoice digest/nonce stored', undefined, i);
      for (const b of bInv) if (!after.invoices.some((x) => x.invoiceDigest === b)) ctx.fail('I2', 'previously held invoice lost', b, i);
      const bRc = new Set(beforeDoc.receipts.map((x) => x.receipt.signature));
      for (const e of after.receipts) {
        if (!inv.verifyReceipt(e.receipt)) {
          ctx.fail('I6', bRc.has(e.receipt.signature) ? 'pre-existing receipt invalid (harness)' : 'imported archived receipt with invalid signature accepted', e.receipt, i);
        }
      }
      for (const b of bRc) if (!after.receipts.some((x) => x.receipt.signature === b)) ctx.fail('I2', 'previously held receipt lost', b, i);
      if (!Array.isArray(after.tombstones) || after.tombstones.length > api.MAX_RECONCILIATION_RECORDS) ctx.fail('I5', 'tombstones out of bounds', undefined, i);
      void forged;
    }

    async function run(i, { text, localStore, expectRejectUnlessEqual, forgedDoc, label }) {
      let v;
      try { v = await newVault(localStore); } catch (e) { ctx.fail('HARNESS', `vault setup failed ${e?.message}`, label, i); return { accepted: false, thrown: e }; }
      const { store, vault } = v;
      const before = store.snapshot();
      const beforeDoc = localStore === null ? { records: [], invoices: [], receipts: [], tombstones: [] } : JSON.parse(await openText(localStore, scope, key));
      let preview; let accepted = false; let thrown;
      try {
        preview = await vault.previewImport(text);
        if (store.snapshot() !== before) ctx.fail('I1', 'previewImport changed the store', label, i);
        await vault.activateImport(preview);
        accepted = true;
      } catch (e) { thrown = e; }
      if (thrown !== undefined) {
        ctx.count(`reject:${thrown?.code ?? thrown?.name}`);
        if (!typed(thrown)) ctx.fail('I3', `non-portable error ${thrown?.name}: ${thrown?.message}`, `${label}: ${text.slice(0, 200)}`, i);
        if (store.snapshot() !== before) ctx.fail('I1', 'rejected import mutated the store', `${label}: ${thrown?.code}`, i);
        return { accepted: false, thrown };
      }
      ctx.count('accepted');
      let parsedEnv; try { parsedEnv = JSON.parse(text); } catch { parsedEnv = undefined; }
      if (expectRejectUnlessEqual && (parsedEnv === undefined || canon(parsedEnv) !== origEnvCanon)) ctx.fail('I4', `unauthenticated mutation accepted (${label})`, text.slice(0, 300), i);
      // Post-state checks using the plaintext we know (forged docs: re-open the text we sealed)
      let importedParsed;
      try { importedParsed = JSON.parse(await openText(text, scope, key)); } catch { importedParsed = undefined; }
      if (importedParsed === undefined) { ctx.fail('HARNESS', 'accepted text cannot be opened by the harness opener', label, i); return { accepted: true }; }
      if (preview.recordCount !== importedParsed.records.length || preview.invoiceCount !== importedParsed.invoices.length || preview.receiptCount !== importedParsed.receipts.length) ctx.fail('I5', 'preview counts differ from imported document', { preview, label }, i);
      await postChecks(i, store, beforeDoc, importedParsed, label, forgedDoc);
      // vault remains usable
      try { await vault.readState(); await vault.exportReceipts(); await vault.exportEncrypted(); } catch (e) { ctx.fail(typed(e) ? 'I6' : 'I3', `post-import use threw ${e?.name}/${e?.code}: ${e?.message}`, label, i); }
      return { accepted: true };
    }

    // Mutation accounting: a mutator that did not change its input (for example a hex mutator that found no field) is counted as
    // 'unchanged' and excluded from the effective-mutation count; the case itself still executes (identity import).
    const noteMutation = (group, changed) => ctx.count(changed ? `mutation-effective:${group}` : `mutation-unchanged:${group}`);

    for (let i = 0; i < ctx.runs; i++) {
      if ((i & 255) === 0 && ctx.timeUp()) break;
      const r = rng.child(`case${i}`);
      const kind = r.weighted([[22, 'text'], [18, 'envelope'], [38, 'forged-doc'], [6, 'forged-valid'], [4, 'wrong-key'], [4, 'wrong-scope'], [4, 'size'], [4, 'plain']]);
      const localStore = r.chance(0.7) ? localText : null;
      ctx.tick(); ctx.count(kind);
      switch (kind) {
        case 'text': {
          let t = importedText; const rounds = r.range(1, 3); let k;
          for (let x = 0; x < rounds; x++) { const m = mutateText(r, t); t = m.text; k = m.kind; }
          noteMutation('text', t !== importedText);
          await run(i, { text: t, localStore, expectRejectUnlessEqual: true, label: `text:${k}` });
          break;
        }
        case 'envelope': {
          const { text, kind: mk, changed } = mutateTree(r, importedEnv, { unprefixedHex: true });
          ctx.count(`env:${mk}`); noteMutation('envelope', changed);
          if (!changed) ctx.count(`env-unchanged:${mk}`);
          await run(i, { text, localStore, expectRejectUnlessEqual: true, label: `envelope:${mk}` });
          break;
        }
        case 'forged-doc': {
          const base = r.chance(0.5) ? importedDoc : localDoc;
          const { text: pt, kind: mk, changed } = r.chance(0.15) ? (() => { const m = mutateText(r, JSON.stringify(base)); return { text: m.text, kind: 'text', changed: m.text !== JSON.stringify(base) }; })() : mutateTree(r, base);
          ctx.count(`doc:${mk}`); noteMutation('forged-doc', changed);
          const sealed = await sealText(pt, scope, key, r.child('seal'));
          await run(i, { text: sealed, localStore, expectRejectUnlessEqual: false, forgedDoc: true, label: `forged-doc:${mk}` });
          break;
        }
        case 'forged-valid': {
          // Valid-by-construction random documents: must import, then satisfy post-state invariants.
          const doc = makeDocument(r.child('doc'), scope, { records: r.range(0, 12), invoices: r.range(0, 8), receipts: r.range(0, 6), signReceipt: sign, key: signKey, tombstones: r.range(0, 4), cutoff: r.chance(0.4) });
          if (r.chance(0.5) && localDoc.records.length) doc.records.push({ ...localDoc.records[0] });
          const sealed = await sealText(JSON.stringify(doc), scope, key, r.child('seal'));
          const out = await run(i, { text: sealed, localStore, expectRejectUnlessEqual: false, forgedDoc: true, label: 'forged-valid' });
          if (!out.accepted) ctx.fail('I2-liveness', `valid-by-construction document was rejected (${out.thrown?.code ?? out.thrown?.name}: ${out.thrown?.message})`, `forged-valid records=${doc.records.length} invoices=${doc.invoices.length} receipts=${doc.receipts.length}`, i);
          else ctx.count('forged-valid-imported');
          break;
        }
        case 'wrong-key': {
          const sealed = await sealText(JSON.stringify(importedDoc), scope, otherKey, r.child('seal'));
          await run(i, { text: sealed, localStore, expectRejectUnlessEqual: true, label: 'wrong-key' });
          break;
        }
        case 'wrong-scope': {
          const sc = r.pick([otherScope, otherChain]);
          const sealed = await sealText(JSON.stringify({ ...importedDoc }), sc, key, r.child('seal'));
          await run(i, { text: sealed, localStore, expectRejectUnlessEqual: true, label: 'wrong-scope' });
          break;
        }
        case 'size': {
          const big = r.pick([8_000_001, 9_000_000]);
          await run(i, { text: importedText.slice(0, -2) + 'a'.repeat(big) + '"}', localStore, expectRejectUnlessEqual: true, label: 'oversize-envelope' });
          break;
        }
        case 'plain': {
          const t = r.pick(['', '{}', '[]', 'null', JSON.stringify({ version: 3, records: [] }), JSON.stringify(localDoc), '\u0000', 'x'.repeat(100)]);
          await run(i, { text: t, localStore, expectRejectUnlessEqual: true, label: 'plaintext/garbage' });
          break;
        }
        default: break;
      }
    }
    // inspect (unauthenticated header) fuzz: typed errors only, executed on the same mutants cheaply
    let inspected = 0;
    for (let j = 0; j < Math.min(2000, ctx.runs / 10) && !ctx.timeUp(); j++) {
      const r = rng.child(`inspect${j}`); ctx.tick(); ctx.count('inspect');
      let t;
      if (r.chance(0.5)) { t = mutateText(r, importedText).text; noteMutation('inspect', t !== importedText); }
      else { const m = mutateTree(r, importedEnv, { unprefixedHex: true }); t = m.text; noteMutation('inspect', m.changed); }
      try { const e = api.inspectReconciliationEnvelope(t); if (typeof e.sellerKeyId !== 'string' || typeof e.ciphertext !== 'string') ctx.fail('I3', 'inspect returned malformed envelope', t.slice(0, 200), j); } catch (e) { if (!typed(e)) ctx.fail('I3', `inspect raised ${e?.name}: ${e?.message}`, t.slice(0, 200), j); }
      inspected++;
    }
    return { vault_dist: distInfo(VAULT_DIST), vault_dist_repo_head_sha: gitHead(VAULT_DIST.replace(/\/packages\/ux-vault\/dist\/portable\.js$/, '')), runs_executed_breakdown: { import_cases: ctx.cases - inspected, inspect_cases: inspected }, local_fixture_records: localDoc.records.length, imported_fixture_records: importedDoc.records.length, inspect_cases: inspected, stringifyWithRaw: undefined, importedIds: importedIds.size };
  },
});
