// N8 must reach an actual checkout inclusion. The oracle classifies any later stale claim.
import assert from 'node:assert/strict';
import test from 'node:test';
import { NAMED } from './scenarios.mjs';
import { SyntheticChain } from './chain.mjs';
import { checkoutInclusion, reorgCoverageError, ReorgRpc } from './inclusion.mjs';

const n8 = NAMED.find((s) => s.name === 'N8-included-then-reorg-done-panel');
const hash = '0x' + 'ab'.repeat(32);
const other = '0x' + 'cd'.repeat(32);
const mined = { state: 'mined', success: true, block: 501 };
const text = 'Submitted Status: included in block 501 (not necessarily final yet)';

function run() {
  const results = [{ prepared: true }, { clicked: 'clicked', newHandoffs: 1 }, { orphaned: [hash] },
    { dropped: 1 }, { checked: true, hash, cls: ['unknown'] }, {}];
  const trace = n8.steps.map((step, i) => ({ step, result: results[i], obs: { A: {} } }));
  trace[1].inclusion = checkoutInclusion(text, hash, mined);
  trace[4].checkedTransaction = true;
  return trace;
}

test('only the N8 prefix requires a verified inclusion and its own recheck', () => {
  assert.deepEqual(NAMED.filter((s) => s.requireCheckoutReorg), [n8]);
  const trace = run();
  assert.deepEqual(trace[1].inclusion, { hash, block: 501 });
  assert.equal(reorgCoverageError(trace), null);
});

test('only the checked transaction counts, including a null result after a drop', () => {
  const rpc = new ReorgRpc(new SyntheticChain());
  rpc.answer('eth_getTransactionByHash', [hash]);
  rpc.lookups.clear();
  rpc.answer('eth_chainId', []);
  rpc.answer('eth_getTransactionByHash', [other]);
  assert.equal(rpc.lookups.has(hash), false);
  assert.equal(rpc.answer('eth_getTransactionByHash', [hash]), null);
  assert.equal(rpc.lookups.has(hash), true);
});

test('mining without the checkout inclusion does not exercise N8', () => {
  const trace = run();
  for (const [shown, tx, truth] of [
    ['Your RPC returned an unexpected receipt shape.', hash, mined],
    [undefined, hash, mined],
    [text, undefined, mined],
    [text, hash, { state: 'mempool' }],
    [text, hash, { ...mined, success: false }],
    [text, hash, { ...mined, block: 50 }],
  ]) {
    trace[1].inclusion = checkoutInclusion(shown, tx, truth);
    assert.match(reorgCoverageError(trace), /inclusion/);
  }
});

test('a missing or unrelated reorg, drop, check or reload cannot be covered by the control suffix', () => {
  for (const [i, result] of [[2, { orphaned: [other] }], [3, { dropped: 0 }],
    [4, { checked: false, hash }], [4, { checked: true, hash: other }], [5, undefined]]) {
    const trace = run();
    const suffix = { ...trace[i], step: { ...trace[i].step, suffix: true } };
    trace[i].result = result;
    assert.match(reorgCoverageError([...trace, suffix]), /N8/);
  }
  const trace = run();
  trace[4].step = { ...trace[4].step, suffix: true };
  assert.match(reorgCoverageError(trace), /N8/);
});

test('the recheck and reload must observe the same checkout tab', () => {
  for (const i of [4, 5]) {
    const trace = run();
    trace[i].obs.A = 'closed';
    assert.match(reorgCoverageError(trace), /N8/);
    trace[i].obs = { A: {}, B: {} };
    trace[i].step = { ...trace[i].step, tab: 'B' };
    assert.match(reorgCoverageError(trace), /N8/);
  }
});

test('a click alone, unclassified row or missing lookup cannot count as the recheck', () => {
  for (const cls of [[], undefined]) {
    const trace = run();
    trace[4].result.cls = cls;
    assert.match(reorgCoverageError(trace), /check/);
  }
  const trace = run();
  trace[4].checkedTransaction = false;
  assert.match(reorgCoverageError(trace), /check/);
  // A stale success still goes to the unchanged strict oracle as an app failure.
  trace[4].checkedTransaction = true;
  trace[4].result.cls = ['success'];
  assert.equal(reorgCoverageError(trace), null);
});
