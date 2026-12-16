// node --test scripts/qualification/tor-recovery/lib/journal-view.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FORBIDDEN_CLAIMS, viewFromDom, viewFromPlaintext } from './journal-view.mjs';

const plain = JSON.stringify([
  [{ id: 'a', key: '0x1', chainId: 84532, account: '0x2', kind: 'payment', createdAt: 5, status: 'submitted', hash: '0x3', nonce: 7, replacements: ['0x4', '0x5'] }],
  [{ id: 'b', key: '0x6', chainId: 84532, account: '0x2', kind: 'payment', createdAt: 6, status: 'unknown' }],
]);

test('plaintext and DOM views agree for the same records, including list membership and joined replacements', () => {
  const dom = {
    headings: ['Active attempts (1)', 'Dismissed payments (1)'],
    articles: [
      { title: 'payment · submitted', fields: { 'Attempt ID': 'a', 'Intent key': '0x1', 'Chain ID': '84532', Account: '0x2', 'Created (Unix milliseconds)': '5', 'Transaction hash': '0x3', 'Observed nonce': '7', 'Linked replacement hashes': '0x4, 0x5' } },
      { title: 'payment · unknown', fields: { 'Attempt ID': 'b', 'Intent key': '0x6', 'Chain ID': '84532', Account: '0x2', 'Created (Unix milliseconds)': '6' } },
    ],
  };
  assert.deepEqual(viewFromDom(dom), viewFromPlaintext(plain));
});

test('a record shown in the wrong list, or with a changed field, makes the views differ', () => {
  const swapped = { headings: ['Active attempts (0)', 'Dismissed payments (2)'], articles: [{ title: 'payment · submitted', fields: {} }, { title: 'payment · unknown', fields: {} }] };
  assert.notDeepEqual(viewFromDom(swapped).map((r) => r.list), viewFromPlaintext(plain).map((r) => r.list));
});

test('the forbidden-claims pattern catches completeness, freshness and safety wording and leaves the real messages alone', () => {
  for (const bad of ['Journal complete', 'This backup is up to date', 'Your payments are secure', 'verified backup', 'all payments are listed', 'The latest backup', 'anonymous', 'Safe to pay']) {
    assert.match(bad, FORBIDDEN_CLAIMS, bad);
  }
  for (const ok of ['Journal opened. These records describe local wallet activity. Chain outcomes require separate verification.', 'Unable to open this journal. Check the file and passphrase.', 'An attempt can still be unresolved after dismissal.']) {
    assert.doesNotMatch(ok, FORBIDDEN_CLAIMS, ok);
  }
});
