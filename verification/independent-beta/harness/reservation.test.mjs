import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyReservation, withReservationFault } from './reservation.mjs';
import { MockRpc } from './rpc.mjs';
import { observeSeller } from './seller.mjs';
import { SellerOracle } from './seller-oracle.mjs';
import { SELLER_NAMED } from './seller-scenarios.mjs';

test('M11 and M15 require an interrupted replay, competing payment and two-tab recovery', () => {
  for (const id of ['M11', 'M15']) {
    const { steps } = SELLER_NAMED.find((s) => s.name.startsWith(id + '-'));
    assert.deepEqual(steps.filter((s) => s.reservation).map((s) => [s.op, s.reservation]), [
      ['scan', 'interrupt'], ['pay', 'pay'], ['scan', 'competing'],
      [id === 'M11' ? 'confirm' : 'manualLink', 'decision'], ['scan', 'restored'], ['compareTabs', 'restored'],
    ]);
    assert.deepEqual(steps.filter((s) => s.expectFault).map((s) => s.reservation), ['interrupt', 'competing']);
    assert.ok(steps.every((s) => s.failAfterCalls === undefined));
  }
  assert.equal(SELLER_NAMED.find((s) => s.name.startsWith('M5-')).steps.find((s) => s.expectFault).failAfterCalls, 6);
});

const [first, second, invoice] = ['11', '22', 'ab'].map((s) => '0x' + s.repeat(32));

async function rpcRoute(rpc) {
  let dispatch;
  await rpc.install({ route: (_, handler) => { dispatch = handler; } }, '', { guard: false });
  return (body) => dispatch({
    request: () => ({ method: () => 'POST', postData: () => typeof body === 'string' ? body : JSON.stringify(body) }),
    fulfill: (r) => r.status,
    abort: (reason) => reason,
  });
}

test('the interruption waits for a log read, including a batch, and clears after a thrown scan', async () => {
  const rpc = new MockRpc({});
  const send = await rpcRoute(rpc);
  const setup = { method: 'eth_chainId' };
  const logs = { method: 'eth_getLogs' };
  for (const body of [logs, [setup, logs]]) {
    const r = await withReservationFault(rpc, 'interrupt', first, async (arm) => {
      arm();
      for (let i = 0; i < 8; i++) assert.equal(await send(setup), 200);
      assert.equal(await send(body), 'connectionreset');
      assert.equal(await send(setup), 'connectionreset');
      return { outcome: 'error' };
    });
    assert.equal(r.faultFired, true);
    assert.equal(await send(setup), 200);
  }
  await assert.rejects(withReservationFault(rpc, 'interrupt', first, async (arm) => {
    arm();
    await send(logs);
    throw new Error('scan failed');
  }), /scan failed/);
  assert.equal(rpc.mode, 'up');
  assert.equal(rpc.failOnLogs, false);
});

test('Resume must query the original receipt, and never withholds the competitor or a later replay', async () => {
  const rpc = new MockRpc({ receiptObject: (h) => h });
  const receipt = (h) => rpc.answer('eth_getTransactionReceipt', [h]);
  for (const hit of [false, true]) {
    const r = await withReservationFault(rpc, 'competing', first, async (arm) => {
      arm();
      assert.equal(receipt(second), second);
      if (hit) assert.equal(receipt(first), null);
      return { outcome: 'finished' };
    });
    assert.equal(r.faultFired, hit);
    assert.equal(receipt(first), first);
  }
  await assert.rejects(withReservationFault(rpc, 'competing', first, async (arm) => {
    arm();
    throw new Error('scan failed');
  }), /scan failed/);
  assert.equal(receipt(first), first);
});

const held = 'Unverified observation.';
const one = 'Linked to a verified observation. Distinct linked observations: 1. Linked total equals the expected net amount.';
const both = 'Linked to a verified observation. Distinct linked observations: 2. Multiple linked observations. Linked total is above the expected net amount.';
const row = (hash, status = 'Router-verified when scanned') =>
  `Transaction: ${hash} Manual invoice link (or a local match you confirmed): ${invoice} ${status}`;
const view = (text, ...storedRows) => ({
  ledgerLocked: false, storedRows, cards: [{ digest: invoice, text }],
  matches: ['Claimed, not confirmed', 'Transaction ' + second], buttons: ['Add verified payment to ledger'],
});
const single = view(one, row(first));
const reserved = view(held, row(first, held));
const world = {
  chain: { truth: () => ({ success: true }) },
  payments: { X: [{ hash: first }, { hash: second }] },
  actions: { X: [{ op: 'confirm', proposalFor: invoice }] },
};

test('a scan error only qualifies when the original linked observation becomes unverified', () => {
  const initial = { ...world, payments: { X: [{ hash: first }] } };
  const check = (after, outcome = 'error') => verifyReservation({ reservation: 'interrupt' }, initial, { S1: single }, { S1: after }, { outcome });
  assert.equal(check(reserved), true);
  assert.equal(check(reserved, 'finished'), false);
  for (const invalid of [single, view(held), view(held, row(second, held)), view(held, row(first)),
    view(held, row(first, held).replace(invoice, second)), view(held, row(first, held), row(first, held))]) {
    assert.equal(check(invalid), false);
  }
});

test('the reservation and the distinct live candidate must persist until the seller decision', () => {
  const check = (before, w = world) => verifyReservation({ op: 'confirm', reservation: 'decision' },
    w, { S1: before }, { S1: reserved }, { clicked: 'no-button', effective: false });
  assert.equal(check(reserved), true);
  assert.equal(check(reserved, { ...world, payments: { X: [{ hash: first }, { hash: first }] } }), false);
  for (const before of [single, { ...reserved, buttons: [] }, { ...reserved, ledgerLocked: true },
    { ...reserved, matches: ['Transaction ' + first] }, { ...reserved, matches: ['Earlier result from this session. Transaction ' + second] },
    { ...reserved, matches: ['Claimed, not confirmed: Transaction ' + second] },
    { ...reserved, ledgerText: 'Exact local match proposed: invoice ' + invoice }]) assert.equal(check(before), false);
});

test('a clicked refusal or an accepted manual annotation must agree with both reloaded ledgers', () => {
  for (const linked of [false, true]) {
    const w = linked ? { ...world, actions: { X: [...world.actions.X, { op: 'manualLink' }] } } : world;
    const after = linked ? view(held + ' ' + one, row(first, held), row(second)) : reserved;
    const check = (result) => verifyReservation({ op: 'manualLink', reservation: 'decision' }, w, { S1: reserved }, { S1: after }, result);
    const result = { clicked: 'clicked', linked, refused: !linked };
    assert.equal(check(result), true);
    const oracle = new SellerOracle({ ...w, scans: {}, chain: { ...w.chain, head: 300 } }, { X: { units: '1000000' } });
    const before = { S1: { cards: [{ units: '1000000', text: held }] } };
    oracle.check(8, { op: 'manualLink', tab: 'S1', intent: 'X' }, before, {}, result);
    assert.equal(oracle.ambiguities.some((a) => a.inv === 'SA8'), linked);
    assert.equal(check({ clicked: 'clicked', linked, refused: linked }), false);
    assert.equal(check({ linked: false, reason: 'no-add-button' }), false);
    const restored = linked ? view(both, row(first), row(second)) : single;
    const compare = (S2) => verifyReservation({ op: 'compareTabs', reservation: 'restored' }, w, {}, { S1: restored, S2 });
    assert.equal(compare(restored), true);
    assert.equal(compare(view(one, row(second))), false);
    assert.equal(compare(reserved), false);
  }
});

test('SI11 sees a late exact offer even without a confirm control in the ledger', async (t) => {
  const ledger = {
    innerText: 'x'.repeat(12_001) + ' Exact local match proposed: invoice ' + invoice,
    querySelectorAll: (q) => q === 'li.card' ? [{ innerText: `Invoice ${invoice} 1000000 base units of native. ${held}` }] : [],
  };
  globalThis.document = { querySelector: (q) => q.includes('ledger') ? ledger : null, querySelectorAll: () => [] };
  globalThis.location = {};
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
  });
  const page = { isClosed: () => false, evaluate: (fn, arg) => fn(arg) };
  const ordinary = await observeSeller(page);
  assert.equal(ordinary.ledgerText.length, 12_000);
  assert.equal(ordinary.storedRows, undefined);
  const obs = await observeSeller(page, true);
  const oracle = new SellerOracle({ ...world, scans: {}, chain: { ...world.chain, head: 300 } }, { X: { units: '1000000' } });
  oracle.check(7, { op: 'scan', tab: 'S1' }, {}, { S1: obs }, {});
  assert.ok(oracle.violations.some((v) => v.inv === 'SI11'));
});

test('a numeric outage refuses even malformed requests before parsing', async () => {
  const rpc = new MockRpc({});
  const send = await rpcRoute(rpc);
  rpc.failAfter = 0;
  assert.equal(await send('{'), 'connectionreset');
});
