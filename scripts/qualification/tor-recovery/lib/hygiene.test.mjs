import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanBuffer } from './canary.mjs';
import { fixtureCanaries } from './hygiene.mjs';

const fx = {
  journal: { passphrase: 'journal-pass-phrase-aaaa', values: { account: `0x${'a1'.repeat(20)}`, unknownKey: `0x${'b2'.repeat(32)}`, chainId: 84532, nonce: 37, originalHash: `0x${'c3'.repeat(32)}` } },
  keystore: { passphrase: 'keystore-pass-phrase-bbbb', secrets: { spendingKey: 'd4'.repeat(32), viewingKey: 'e5'.repeat(32), signingKey: 'f6'.repeat(32) } },
  vectorKeystore: { passphrase: 'vector-pass-phrase-cccc', secrets: { spendingKey: `0x${'11'.repeat(32)}`, viewingKey: `0x${'22'.repeat(32)}`, signingKey: `0x${'55'.repeat(32)}` } },
  spec18: { passphrase: 'spec18-pass-phrase-dddd', expected: [{ privateKey: `0x${'77'.repeat(32)}` }, { privateKey: `0x${'88'.repeat(32)}` }] },
};

test('every secret-bearing fixture field becomes a labelled canary of at least 12 characters, split into passphrases, master keys, payment keys and records', () => {
  const c = fixtureCanaries(fx);
  assert.deepEqual(Object.keys(c).sort(), ['masterKeys', 'passphrases', 'paymentKeys', 'records']);
  assert.deepEqual(c.passphrases.map((x) => x.label).sort(), ['journal.passphrase', 'keystore.passphrase', 'spec18.passphrase', 'vectorKeystore.passphrase']);
  assert.deepEqual(c.masterKeys.map((x) => x.label).sort(), ['keystore.signingKey', 'keystore.spendingKey', 'keystore.viewingKey', 'vectorKeystore.signingKey', 'vectorKeystore.spendingKey', 'vectorKeystore.viewingKey']);
  assert.deepEqual(c.paymentKeys.map((x) => x.label), ['spec18.payment[0]', 'spec18.payment[1]']);
  assert.deepEqual(c.records.map((x) => x.label).sort(), ['journal.account', 'journal.originalHash', 'journal.unknownKey'], 'numbers such as chainId and nonce are not canaries');
  for (const list of Object.values(c)) for (const x of list) assert.ok(typeof x.value === 'string' && x.value.length >= 12, x.label);
  const all = Object.values(c).flat();
  assert.equal(new Set(all.map((x) => x.value)).size, all.length, 'no duplicate canary values');
});

test('a 0x prefix does not hide a key: the prefixed and the bare form are both found by the scanner', () => {
  const c = fixtureCanaries(fx);
  const spending = c.masterKeys.find((x) => x.label === 'vectorKeystore.spendingKey');
  assert.ok(scanBuffer(Buffer.from(`0x${'11'.repeat(32)}`), [spending]).length > 0);
  assert.ok(scanBuffer(Buffer.from('11'.repeat(32)), [spending]).length > 0);
});
