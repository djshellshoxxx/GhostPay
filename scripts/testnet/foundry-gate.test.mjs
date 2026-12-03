// node --test scripts/testnet/foundry-gate.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foundryGate, foundryRequired } from './foundry-gate.mjs';

test('cast present: run, neither skip nor fail', () => {
  assert.deepEqual(foundryGate({ env: {}, hasCast: true }), { skip: false, fail: false });
  assert.deepEqual(foundryGate({ env: { CI: 'true' }, hasCast: true }), { skip: false, fail: false });
});

test('cast absent locally: skip with an explicit reason', () => {
  const g = foundryGate({ env: {}, hasCast: false });
  assert.equal(g.fail, false);
  assert.match(String(g.skip), /cast.*not found.*REQUIRE_FOUNDRY=1/);
});

test('cast absent with REQUIRE_FOUNDRY=1 or CI: fail, never skip', () => {
  for (const env of [{ REQUIRE_FOUNDRY: '1' }, { CI: 'true' }, { CI: '1' }]) {
    const g = foundryGate({ env, hasCast: false });
    assert.equal(g.skip, false, JSON.stringify(env));
    assert.match(String(g.fail), /a skip is not a pass/);
  }
});

test('only the documented values require Foundry', () => {
  assert.equal(foundryRequired({ REQUIRE_FOUNDRY: '0' }), false);
  assert.equal(foundryRequired({ CI: 'false' }), false);
  assert.equal(foundryRequired({}), false);
});
