import { describe, expect, it } from 'vitest';
import { api, backupOf, CasStore, NOW, openVault, otherScope, receiptFor, recordAt, recordInScope, scope, sealBody, stateKey } from './reconciliation.p12f.testutil.js';

/**
 * P12-FINAL U2: import invariants of the encrypted reconciliation vault (M1/M4). Synthetic, deterministic data only.
 * Written to pass on main and on #873; the two behaviours #873 changes are feature-detected and labelled.
 */

const E = (name: string): string => `error.reconciliationVault.${name}`;
const DECRYPT_OR_VALIDATE = E('couldNotDecryptOrValidateTheReconciliationData');
const NO_CURRENT_PREVIEW = E('createACurrentImportPreviewBeforeActivation');
const SAFETY_LIMIT = E('encryptedReconciliationDataExceedsItsSafetyLimit');
const BAD_FORMAT = E('invalidEncryptedReconciliationFormat');
const ANOTHER_SCOPE = E('encryptedReconciliationDataBelongsToAnotherSellerOrChainScope');

/** Awaits `promise`, requires it to reject with a PortableVaultError carrying exactly `code`. */
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as { name: string }).name).toBe('PortableVaultError');
  expect((error as { code?: string }).code).toBe(code);
}

/** A version-3 document body; records must carry a provenance to pass the document check. */
const documentOf = (records: unknown[]) => ({ version: 3, records, invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [], receipts: [] });

/** A local vault holding two records and one archived receipt; returns it with its store. */
async function seeded() {
  const store = new CasStore();
  const vault = await openVault(store);
  await vault.save(recordAt(1));
  await vault.save(recordAt(2));
  await vault.archiveReceipt(receiptFor(1), NOW);
  store.writes = 0;
  store.commits = 0;
  return { store, vault };
}

describe('(1) rejected import leaves the store byte-identical and the vault usable', () => {
  type Env = Record<string, unknown> & { ciphertext: string };
  const tamper = async (edit: (envelope: Env) => void): Promise<string> => {
    const envelope = JSON.parse(await backupOf([recordAt(9)])) as Env;
    edit(envelope);
    return JSON.stringify(envelope);
  };
  // Every authentication or body-validation failure surfaces as one generic code (the vault does not leak which
  // check failed), so the cases that share DECRYPT_OR_VALIDATE are told apart by the positive controls further below.
  const overCap = JSON.stringify({ pad: 'x'.repeat(api.MAX_VAULT_BYTES - 10 + 1) });
  const cases: Array<[string, () => Promise<string> | string, string]> = [
    ['corrupt ciphertext', () => tamper((e) => { e.ciphertext = (e.ciphertext.startsWith('a') ? 'b' : 'a') + e.ciphertext.slice(1); }), DECRYPT_OR_VALIDATE],
    ['flipped last tag byte', () => tamper((e) => { e.ciphertext = e.ciphertext.slice(0, -1) + (e.ciphertext.endsWith('0') ? '1' : '0'); }), DECRYPT_OR_VALIDATE],
    ['wrong key', () => backupOf([recordAt(9)], [], { keyFill: 8 }), DECRYPT_OR_VALIDATE],
    ['truncated ciphertext (even length)', () => tamper((e) => { e.ciphertext = e.ciphertext.slice(0, -2); }), DECRYPT_OR_VALIDATE],
    ['truncated ciphertext (odd length): field check', () => tamper((e) => { e.ciphertext = e.ciphertext.slice(0, -1); }), E('invalidEncryptedReconciliationFields')],
    ['extended ciphertext', () => tamper((e) => { e.ciphertext += '00'; }), DECRYPT_OR_VALIDATE],
    ['truncated envelope text', async () => (await backupOf([recordAt(9)])).slice(0, -40), BAD_FORMAT],
    ['extra envelope field', () => tamper((e) => { e.extra = 1; }), BAD_FORMAT],
    ['missing envelope field', () => tamper((e) => { delete e.iv; }), BAD_FORMAT],
    ['wrong scope (chain)', () => backupOf([], [], { vaultScope: otherScope }), ANOTHER_SCOPE],
    ['header scope rewritten to another chain (header scope comparison rejects before decryption)', () => tamper((e) => { e.chainId = otherScope.chainId; }), ANOTHER_SCOPE],
    // Valid provenance, so the record scope check is what rejects (see the controls below: the same body in this scope is accepted).
    ['body record scope differs from header (resealed under this scope, valid provenance)', () => sealBody(documentOf([{ ...recordInScope(9, otherScope), provenance: 'live-scan' }])), DECRYPT_OR_VALIDATE],
    ['body record has no provenance (resealed under this scope, valid scope)', () => sealBody(documentOf([recordAt(9)])), DECRYPT_OR_VALIDATE],
    ['oversize text (valid JSON padding, one byte over the cap)', () => overCap, SAFETY_LIMIT],
    ['oversize text (not JSON): size is checked before parsing', () => 'x'.repeat(api.MAX_VAULT_BYTES + 1), SAFETY_LIMIT],
    ['empty text', () => '', BAD_FORMAT],
    ['not JSON', () => 'not-json', BAD_FORMAT],
  ];
  for (const [name, make, code] of cases) {
    it(`${name}: previewImport rejects, store untouched, vault usable`, async () => {
      const { store, vault } = await seeded();
      const before = store.snapshot();
      const stateBefore = await stateKey(vault);
      const text = await make();
      await expectCode(vault.previewImport(text), code);
      expect(store.snapshot()).toBe(before);
      expect(store.writes).toBe(0);
      expect(await stateKey(vault)).toBe(stateBefore);
      await vault.save(recordAt(3)); // still usable
      expect((await vault.read()).length).toBe(3);
    });
  }

  it('controls: the same bodies are accepted once the one wrong property is fixed, so each case above is rejected for that property', async () => {
    const { vault } = await seeded();
    // Valid provenance and this scope: accepted.
    const ok = await vault.previewImport(sealBody(documentOf([{ ...recordAt(9), provenance: 'live-scan' }])));
    expect(ok.recordCount).toBe(1);
    // Under the cap with the same JSON-padding shape: not a size rejection (it is not an envelope).
    const underCap = JSON.stringify({ pad: 'x'.repeat(api.MAX_VAULT_BYTES - 10) });
    expect(underCap.length).toBe(api.MAX_VAULT_BYTES);
    await expectCode(vault.previewImport(underCap), BAD_FORMAT);
    expect(JSON.stringify({ pad: 'x'.repeat(api.MAX_VAULT_BYTES - 10 + 1) }).length).toBe(api.MAX_VAULT_BYTES + 1);
  });

  it('AAD binding: header scope rewritten to this vault\'s scope passes the header comparison, then AES-GCM authentication fails on the original-scope AAD', async () => {
    const other = await openVault(new CasStore(), { vaultScope: otherScope });
    const body = documentOf([{ ...recordInScope(9, otherScope), provenance: 'live-scan' }]);
    // Control: header, key derivation and AAD all in otherScope: authenticates and imports.
    expect((await other.previewImport(sealBody(body, { headerScope: otherScope }))).recordCount).toBe(1);
    // Same header and same key derivation, only the bound AAD names the original scope: header comparison passes, GCM rejects.
    const rewritten = sealBody(body, { headerScope: otherScope, keyScope: otherScope, aadScope: scope });
    expect(JSON.parse(rewritten)).toMatchObject({ sellerKeyId: otherScope.sellerKeyId, chainId: otherScope.chainId });
    await expectCode(other.previewImport(rewritten), DECRYPT_OR_VALIDATE);
    // The whole backup sealed under scope A and then relabelled B also fails (key derivation and AAD both differ).
    const relabelled = JSON.parse(await backupOf([recordAt(9)])) as { chainId: number };
    relabelled.chainId = otherScope.chainId;
    await expectCode(other.previewImport(JSON.stringify(relabelled)), DECRYPT_OR_VALIDATE);
  });

  it('a preview object forged by the caller is refused at activation and writes nothing', async () => {
    const { store, vault } = await seeded();
    const before = store.snapshot();
    const forged = { readOnly: false, recordCount: 1, invalidatedCount: 0, invoiceCount: 0, receiptCount: 0 };
    await expectCode(vault.activateImport(forged), NO_CURRENT_PREVIEW);
    expect(store.snapshot()).toBe(before);
  });

  it('a preview from another handle is refused (previews are per handle)', async () => {
    const { store, vault } = await seeded();
    const other = await openVault(store);
    const preview = await other.previewImport(await backupOf([recordAt(9)]));
    const before = store.snapshot();
    await expectCode(vault.activateImport(preview), NO_CURRENT_PREVIEW);
    expect(store.snapshot()).toBe(before);
  });

  it('a locked-then-unlocked vault invalidates an earlier preview', async () => {
    const { store, vault } = await seeded();
    const preview = await vault.previewImport(await backupOf([recordAt(9)]));
    vault.lock();
    await vault.unlock(new Uint8Array(32).fill(7));
    const before = store.snapshot();
    await expectCode(vault.activateImport(preview), NO_CURRENT_PREVIEW);
    expect(store.snapshot()).toBe(before);
  });
});

describe('(2) store failures never report success and never leave partial state', () => {
  for (const failure of ['quota', 'abort'] as const) {
    it(`${failure} on the write: activation rejects, ciphertext unchanged, retry succeeds`, async () => {
      const { store, vault } = await seeded();
      const text = await backupOf([recordAt(5), recordAt(6)], [receiptFor(2)]);
      const preview = await vault.previewImport(text);
      const before = store.snapshot();
      store.failures.push(failure);
      await expect(vault.activateImport(preview)).rejects.toThrow(failure === 'quota' ? 'quota' : 'transaction aborted');
      expect(store.snapshot()).toBe(before);
      // The same preview stays usable for a retry (it is only dropped after a successful activation).
      await vault.activateImport(preview);
      const s = await vault.readState();
      expect(s.records.map((r) => r.id).sort()).toEqual([1, 2, 5, 6].map((n) => recordAt(n).id).sort());
      expect(s.receipts.length).toBe(2);
    });
  }

  it('lost ack (write committed, promise rejected): rejects, but the stored state is the complete merge, never partial', async () => {
    const { store, vault } = await seeded();
    const text = await backupOf([recordAt(5), recordAt(6)], [receiptFor(2)]);
    const preview = await vault.previewImport(text);
    store.failures.push('throw-after-commit');
    await expect(vault.activateImport(preview)).rejects.toThrow('connection lost after commit');
    expect(store.commits).toBe(1);
    // A fresh handle re-reads the store: the whole backup is present (atomic single-document write).
    const reread = await openVault(store);
    const s = await reread.readState();
    expect(s.records.map((r) => r.id).sort()).toEqual([1, 2, 5, 6].map((n) => recordAt(n).id).sort());
    expect(s.receipts.length).toBe(2);
    // Retrying the same preview after a lost ack is safe: no duplicates, same logical state.
    const logical = await stateKey(reread);
    await vault.activateImport(preview);
    expect(await stateKey(vault)).toBe(logical);
    expect((await vault.read()).length).toBe(4);
  });

  it('exhausted CAS retries (4 consecutive conflicts) reject and leave the other writer\'s data intact', async () => {
    const { store, vault } = await seeded();
    const rival = await openVault(store);
    const preview = await vault.previewImport(await backupOf([recordAt(5)]));
    let n = 10;
    const interfere = async (): Promise<void> => {
      await rival.save(recordAt(n++));
      store.beforeSwap = interfere; // conflict again on the next attempt
    };
    store.beforeSwap = interfere;
    await expectCode(vault.activateImport(preview), E('reconciliationDataChangedInAnotherTabReloadAndTryAgain'));
    const ids = (await rival.read()).map((r) => r.id);
    expect(ids).not.toContain(recordAt(5).id); // import was not applied
    expect(ids.length).toBe(2 + 4); // exactly the rival's four writes landed; none lost
  });
});

describe('(3) idempotent re-import', () => {
  it('second activation of the same backup changes no logical state, adds no duplicates', async () => {
    const { vault } = await seeded();
    const text = await backupOf([recordAt(5), recordAt(6)], [receiptFor(2)]);
    await vault.activateImport(await vault.previewImport(text));
    const once = await stateKey(vault);
    const second = await vault.previewImport(text);
    expect(second.invalidatedCount).toBe(0);
    await vault.activateImport(second);
    expect(await stateKey(vault)).toBe(once);
    const s = await vault.readState();
    expect(new Set(s.records.map((r) => r.id)).size).toBe(s.records.length);
    expect(new Set(s.receipts.map((r) => r.receipt.signature)).size).toBe(s.receipts.length);
    expect(s.records.length).toBe(4);
    expect(s.receipts.length).toBe(2);
  });

  it('re-activating one preview twice is refused the second time (preview is single-use)', async () => {
    const { vault } = await seeded();
    const preview = await vault.previewImport(await backupOf([recordAt(5)]));
    await vault.activateImport(preview);
    await expectCode(vault.activateImport(preview), NO_CURRENT_PREVIEW);
  });

  it('importing a vault\'s own export into itself keeps the logical state', async () => {
    const { vault } = await seeded();
    const before = await stateKey(vault);
    await vault.activateImport(await vault.previewImport(await vault.exportEncrypted()));
    expect(await stateKey(vault)).toBe(before);
  });
});

describe('(4) concurrent activation from two handles sharing one CAS store', () => {
  it('two different backups both land (CAS retry), nothing lost or duplicated', async () => {
    const store = new CasStore();
    const a = await openVault(store);
    const b = await openVault(store);
    await a.save(recordAt(1));
    store.yieldBeforeSwap = true;
    const pa = await a.previewImport(await backupOf([recordAt(5), recordAt(6)], [receiptFor(5)]));
    const pb = await b.previewImport(await backupOf([recordAt(7), recordAt(6)], [receiptFor(7)]));
    const results = await Promise.allSettled([a.activateImport(pa), b.activateImport(pb)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
    expect(fulfilled).toBeGreaterThanOrEqual(1);
    const sigs = (await (await openVault(store)).readState()).receipts.map((r) => r.receipt.signature).sort();
    const c = await openVault(store);
    const s = await c.readState();
    const ids = s.records.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length); // no duplicate (record 6 is in both backups)
    expect(ids).toContain(recordAt(1).id); // pre-existing record never lost
    if (fulfilled === 2) {
      expect([...ids].sort()).toEqual([1, 5, 6, 7].map((n) => recordAt(n).id).sort());
      expect(s.receipts.length).toBe(2);
      expect(sigs).toEqual([receiptFor(5).signature, receiptFor(7).signature].sort());
    } else {
      // The documented alternative: one side reports a conflict and is not applied; the other is fully applied.
      expect(fulfilled).toBe(1);
      const ra = results[0];
      const rejection = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejection?.reason).toMatchObject({ code: E('reconciliationDataChangedInAnotherTabReloadAndTryAgain') });
      // The fulfilled side is complete: every record and receipt of its backup is present, and nothing of the other's is.
      const aWon = ra?.status === 'fulfilled';
      const expected = aWon ? [1, 5, 6] : [1, 6, 7];
      expect([...ids].sort()).toEqual(expected.map((n) => recordAt(n).id).sort());
      expect(s.receipts.length).toBe(1);
      expect(sigs).toEqual([receiptFor(aWon ? 5 : 7).signature]);
    }
  });

  it('forced interleave: rival commits between A\'s snapshot and its CAS; A retries on fresh data and keeps the rival\'s write', async () => {
    const store = new CasStore();
    const a = await openVault(store);
    const b = await openVault(store);
    await a.save(recordAt(1));
    const pa = await a.previewImport(await backupOf([recordAt(5)]));
    store.beforeSwap = () => b.save(recordAt(8));
    await a.activateImport(pa);
    const ids = (await a.read()).map((r) => r.id).sort();
    expect(ids).toEqual([1, 5, 8].map((n) => recordAt(n).id).sort());
    expect(store.commits).toBe(3); // A's seed save, the rival's write, then A's import on retry
  });

  it('same backup activated concurrently from both handles converges to one copy', async () => {
    const store = new CasStore();
    const a = await openVault(store);
    const b = await openVault(store);
    store.yieldBeforeSwap = true;
    const text = await backupOf([recordAt(5)], [receiptFor(5)]);
    const [pa, pb] = [await a.previewImport(text), await b.previewImport(text)];
    await Promise.allSettled([a.activateImport(pa), b.activateImport(pb)]);
    const s = await (await openVault(store)).readState();
    expect(s.records.length).toBe(1);
    expect(s.receipts.length).toBe(1);
  });
});

describe('(5) session binding', () => {
  it('guard throws after preview, before activation: refuses, store unchanged', async () => {
    const store = new CasStore();
    let locked = false;
    const vault = await openVault(store, { guard: () => { if (locked) throw new Error('session locked'); } });
    await vault.save(recordAt(1));
    const preview = await vault.previewImport(await backupOf([recordAt(5)]));
    const before = store.snapshot();
    store.writes = 0;
    locked = true;
    await expect(vault.activateImport(preview)).rejects.toThrow('session locked');
    expect(store.snapshot()).toBe(before);
    expect(store.writes).toBe(0);
    locked = false; // user returns: a stale preview still activates only if the vault handle never relocked
    await vault.activateImport(preview);
    expect((await vault.read()).length).toBe(2);
  });

  it('guard flips while the write is awaited (inside the store transaction): CAS guard throws, nothing committed', async () => {
    const store = new CasStore();
    let switched = false;
    const vault = await openVault(store, { guard: () => { if (switched) throw new Error('account switched'); } });
    await vault.save(recordAt(1));
    const preview = await vault.previewImport(await backupOf([recordAt(5)]));
    const before = store.snapshot();
    store.beforeSwap = (): void => { switched = true; };
    await expect(vault.activateImport(preview)).rejects.toThrow('account switched');
    expect(store.snapshot()).toBe(before);
  });

  it('lock() between preview and activation refuses; store unchanged', async () => {
    const { store, vault } = await seeded();
    const preview = await vault.previewImport(await backupOf([recordAt(5)]));
    const before = store.snapshot();
    vault.lock();
    await expectCode(vault.activateImport(preview), E('theReconciliationVaultIsLocked'));
    expect(store.snapshot()).toBe(before);
  });

  it('sweep: guard throwing at the Nth call of activation never yields partial state (unchanged or the complete merge)', async () => {
    const text = await backupOf([recordAt(5), recordAt(6)], [receiptFor(2)]);
    let sawCommitThenReject = false;
    let sawUnchanged = false;
    for (let n = 1; n <= 80; n++) {
      const store = new CasStore();
      let calls = Infinity;
      const vault = await openVault(store, { guard: () => { if (--calls < 0) throw new Error(`guard@${n}`); } });
      await vault.save(recordAt(1));
      const preview = await vault.previewImport(text);
      const before = store.snapshot();
      calls = n;
      let ok = true;
      try { await vault.activateImport(preview); } catch { ok = false; }
      calls = Infinity;
      const after = await openVault(store);
      const s = await after.readState();
      if (ok) {
        expect(s.records.length).toBe(3);
        break;
      }
      if (store.snapshot() === before) sawUnchanged = true;
      else {
        sawCommitThenReject = true; // committed, then a later guard rejected: reported failure although durable (residual, same as a lost ack)
        expect(s.records.length).toBe(3);
        expect(s.receipts.length).toBe(1);
      }
      if (store.snapshot() === before) expect(s.records.length).toBe(1);
    }
    expect(sawUnchanged).toBe(true);
    // Named residual: the post-commit guard() in change() can reject an activation whose write is durable.
    expect(sawCommitThenReject).toBe(true);
  });
});

describe('(6) same-id record with different content (P12F-015 contract, as implemented)', () => {
  // CHARACTERIZATION: pins the current recordCount semantics. The owner should flip the recordCount assertion when P12F-015 is fixed.
  it('characterization (P12F-015): records: local wins; the preview still counts the conflicting backup record in recordCount; no conflict is reported', async () => {
    const { vault } = await seeded();
    const conflicting = recordAt(1, '999999'); // same id as local record 1, different amount
    const preview = await vault.previewImport(await backupOf([conflicting, recordAt(5)]));
    // CHARACTERIZATION: recordCount is backup.records.length (2), not "records that will be added" (1); no skipped/conflict field for records.
    expect(preview.recordCount).toBe(2);
    expect(preview.invalidatedCount).toBe(0);
    await vault.activateImport(preview);
    const s = await vault.readState();
    expect(s.records.length).toBe(3);
    expect(s.records.find((r) => r.id === recordAt(1).id)?.amountMinorUnits).toBe('42'); // local wins
    expect(s.records.some((r) => r.amountMinorUnits === '999999')).toBe(false);
  });

  // CHARACTERIZATION: the main branch asserts two receipts per payment (P12F-003); #873 asserts one plus a skipped count.
  // The owner should drop the main-side assertion when #873 lands (this test already follows the #873 contract if present).
  it('characterization (P12F-003): receipts: a different signed receipt for an already archived payment', async () => {
    const { vault } = await seeded();
    const rival = receiptFor(1, 1_700_000_999); // same payment as local receipt 1, different issuedAt and signature
    expect(rival.signature).not.toBe(receiptFor(1).signature);
    const preview = await vault.previewImport(await backupOf([], [rival]));
    await vault.activateImport(preview);
    const count = (await vault.readState()).receipts.length;
    if ('receiptSkippedCount' in preview) {
      // #873 contract: local receipt kept, skipped receipt is disclosed to the caller.
      expect(count).toBe(1);
      expect(preview.receiptSkippedCount).toBe(1);
    } else {
      // main (pre-#873): archive dedupes by signature only, so two authoritative receipts for one payment coexist.
      expect(preview.receiptCount).toBe(1);
      expect(count).toBe(2);
    }
  });
});

describe('(7) delete-then-older-backup re-adds the receipt (P12F-010), and reorg tombstones', () => {
  // CHARACTERIZATION: pins the current resurrection. The owner should flip the final assertion (expect no receipt) when P12F-010 is fixed.
  it('characterization (P12F-010): a deleted archived receipt is resurrected by importing a backup taken before deletion', async () => {
    const { vault } = await seeded();
    const older = await vault.exportEncrypted();
    const sig = receiptFor(1).signature;
    await vault.removeReceipt(sig);
    expect((await vault.readState()).receipts.length).toBe(0);
    await vault.activateImport(await vault.previewImport(older));
    // RESIDUAL, not a security property: there is no receipt tombstone, so deletion is not durable against old backups.
    expect((await vault.readState()).receipts.map((r) => r.receipt.signature)).toEqual([sig]);
  });

  it('a reorg tombstone is durable against an older backup even after the records are cleared; the cutoff alone does not cover later observations', async () => {
    const store = new CasStore();
    const vault = await openVault(store);
    // Both observations were recorded AFTER the reorg cutoff time, so the cutoff cannot invalidate them on import:
    // only a tombstone can. R1's block is replaced by the reorg (tombstoned); R2's block is still canonical.
    const replaced = { ...recordAt(1), recordedAt: NOW + 10 };
    const canonical = { ...recordAt(2), recordedAt: NOW + 10 };
    await vault.save(replaced);
    await vault.save(canonical);
    const older = await vault.exportEncrypted();
    await vault.invalidateFrom(0n, [], (height) => Promise.resolve(height === BigInt(replaced.blockNumber) ? `0x${'9'.repeat(64)}` : canonical.blockHash));
    const statuses = async (): Promise<Array<[string, string]>> => (await vault.read()).map((r): [string, string] => [r.id, r.evidenceStatus]).sort();
    expect(await statuses()).toEqual([[replaced.id, 'invalidated-after-reorg'], [canonical.id, 'verified-at-scan']].sort());
    // clearRecords keeps tombstones and the cutoff, drops every record: nothing local is known, so mergeImport's
    // "known local id" shortcut cannot explain what follows.
    await vault.clearRecords();
    expect((await vault.read()).length).toBe(0);
    await vault.activateImport(await vault.previewImport(older));
    const after = await vault.read();
    expect(after.length).toBe(2);
    const byId = new Map(after.map((r) => [r.id, r]));
    expect(byId.get(replaced.id)?.evidenceStatus).toBe('invalidated-after-reorg'); // tombstone applied to the imported record
    expect(byId.get(canonical.id)?.evidenceStatus).toBe('verified-at-scan'); // no tombstone, cutoff does not cover it
  });

  it('control: without a tombstone the same clear-then-import brings the records back valid', async () => {
    const vault = await openVault(new CasStore());
    await vault.save({ ...recordAt(1), recordedAt: NOW + 10 });
    const older = await vault.exportEncrypted();
    await vault.clearRecords();
    await vault.activateImport(await vault.previewImport(older));
    const after = await vault.read();
    expect(after.length).toBe(1);
    expect(after.every((r) => r.evidenceStatus === 'verified-at-scan')).toBe(true);
  });
});
