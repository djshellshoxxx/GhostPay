// M12 must exercise deletion and restoration, irrespective of whether the product verdict is correct.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SELLER_NAMED, SELLER_CONTROLS, sellerGenerated } from './seller-scenarios.mjs';
import { SellerOracle } from './seller-oracle.mjs';
import { deleteObservations, importBackup } from './seller.mjs';
import { restoreObservation } from './restore.mjs';

const hash = '0x' + 'ab'.repeat(32);
const confirmation = 'Delete encrypted observations in this seller and chain scope? Reorg invalidation history will be retained.';
const preview = '1 historical observation; 2 registered invoices; 0 archived receipts. Activating would mark 1 observation invalid because of reorg history.';

// A click that accepts its dialog or closes the preview can leave the ledger entirely unchanged.
function page({ stored, onDelete, onImport, text = preview, accept = true }) {
  let dialog;
  const button = (name) => ({
    ...shown(true),
    async click() {
      if (name === 'Delete encrypted observations') {
        dialog({ type: () => 'confirm', message: () => confirmation, accept: async () => {
          if (!accept) throw new Error('dismissed');
          if (onDelete) stored = onDelete;
        } });
      }
      if (name === 'Activate previewed historical records' && onImport) stored = onImport;
    },
  });
  function shown(ok) {
    return { first() { return this; }, async waitFor() { if (!ok) throw new Error('not visible'); } };
  }
  const ledger = {
    getByText: (label) => shown(label === stored),
    getByRole: (role, { name } = {}) => role === 'button' ? button(name) : { allInnerTexts: async () => [] },
    getByLabel: () => ({ count: async () => 1, setInputFiles: async () => {} }),
    innerText: async () => text,
  };
  return {
    getByRole: () => ledger,
    once: (_, fn) => { dialog = fn; },
    off: () => { dialog = undefined; },
    waitForTimeout: async () => {},
  };
}

const zero = '0 stored records in the current seller and chain scope.';
const one = '1 stored record in the current seller and chain scope.';

test('M12 confirmation alone, a refused dialog and deleting an already-empty ledger are ineffective', async () => {
  for (const state of [{ stored: one }, { stored: one, accept: false }, { stored: zero }]) {
    assert.equal((await deleteObservations(page(state))).deleted, false);
  }
  assert.equal((await deleteObservations(page({ stored: one, onDelete: zero }))).deleted, true);
});

test('M12 requires an empty destination, one historical observation and an effective activation', async () => {
  const restore = (options) => importBackup(page({ stored: zero, onImport: one, ...options}), 'synthetic');
  for (const state of [{ onImport: null}, { stored: one }, { text: '0 historical observations.'},
    { text: preview.replace('mark 1 observation', 'mark no observations') }]) {
    assert.equal((await restore(state)).imported, false);
  }
  const result = await restore({});
  assert.equal(result.imported, true);
  assert.match(result.previewText.join(' '), /1 historical observation;/);
});

const units = '498750000000000000';
const invoice = '0x' + 'ef'.repeat(32);
const view = (stored, state = 'Reorg invalidated earlier payment evidence.') => ({
  closed: false, ledgerLocked: false,
  ledgerText: stored === null ? zero + ' No records saved.' : one + ' Transaction: ' + stored,
  cards: [{ units, digest: invoice, text: state }, { units: '299250000000000000', text: 'No linked observation.' }],
});

test('only M12 requires an observation before deletion and the same one after activation and fresh reads', () => {
  const guarded = (s) => s.steps.filter((step) => step.expectRecords !== undefined);
  const scenarios = [...SELLER_NAMED, ...SELLER_CONTROLS, sellerGenerated(7)];
  assert.deepEqual(scenarios.filter((s) => guarded(s).length).map((s) => s.name), ['M12-old-backup-cannot-revive-reorged-link']);
  assert.deepEqual(guarded(SELLER_NAMED.find((s) => s.name.startsWith('M12-'))).map((s) => [s.op, s.expectRecords]), [
    ['scan', 1], ['deleteObservations', 0], ['importBackup', 1], ['reload', 1], ['compareTabs', 1],
  ]);
});

test('M12 checks the original transaction, the empty state and the invoice being judged', () => {
  assert.equal(restoreObservation(view(hash), hash, invoice), 1);
  assert.equal(restoreObservation(view(hash), hash, hash), null);
  assert.equal(restoreObservation(view(null, 'No linked observation.'), hash, invoice), 0);
  for (const other of [view('0x' + 'cd'.repeat(32)), view(null), { closed: true }, { ...view(hash), ledgerLocked: true },
    { ...view(hash), cards: [] }, { ...view(hash), ledgerText: zero + ' No records saved. Transaction: ' + hash },
    { ...view(hash), ledgerText: '11 stored records in the current seller and chain scope. Transaction: ' + hash }]) {
    assert.equal(restoreObservation(other, hash, invoice), null);
  }
});

test('restoring the original row with false credit remains a seller oracle violation', () => {
  const restored = view(hash, 'Linked to a verified observation.');
  const world = {
    deletedObservations: true, payments: { X: [{ hash }], C: [] }, actions: { X: [{ op: 'confirm' }], C: [] },
    chain: { head: 502, log: [], truth: () => ({ state: 'dropped' }) },
    scans: {}, reorged: new Set([hash]), lastFinishedScan: { chainLogLen: 0, head: 502 },
  };
  const oracle = new SellerOracle(world, { X: { units }, C: { units: '299250000000000000' } });
  oracle.check(9, { op: 'importBackup', tab: 'S1' }, {}, { S1: restored }, { imported: true });
  assert.equal(restoreObservation(restored, hash, invoice), 1);
  assert.ok(oracle.violations.some((v) => v.inv === 'SI12'));
});
