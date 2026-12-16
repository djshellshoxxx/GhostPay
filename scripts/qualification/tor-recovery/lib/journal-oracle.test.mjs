// node --test scripts/qualification/tor-recovery/lib/journal-oracle.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeJournalFixtures } from './fixtures.mjs';
import { JOURNAL_DOMAIN, oracleOpen } from './journal-oracle.mjs';

const fixtures = await makeJournalFixtures({ seed: 'oracle-seed' });

test('the node:crypto oracle opens the real exporter output and finds the two documented lists', async () => {
  const plain = JSON.parse(await oracleOpen(fixtures.files.newer, fixtures.passphrase));
  assert.equal(plain.length, 2);
  assert.deepEqual(plain.map((list) => list.length), [2, 1]);
  assert.deepEqual(JSON.parse(await oracleOpen(fixtures.files.empty, fixtures.passphrase)), [[], []]);
  assert.ok(plain[0].some((r) => r.key === fixtures.values.submittedKey && r.hash === fixtures.values.originalHash && r.replacements?.[0] === fixtures.values.replacementHash));
});

test('the oracle refuses a wrong passphrase, any changed byte class, a wrong prefix and truncation with distinct internal reasons', async () => {
  const f = fixtures.files.older;
  const body = f.slice(JOURNAL_DOMAIN.length);
  const flip = (s, i) => s.slice(0, i) + (s[i] === '0' ? '1' : '0') + s.slice(i + 1);
  const refusal = async (file, pass = fixtures.passphrase) => oracleOpen(file, pass).then(() => 'accepted', (e) => e.message);
  assert.equal(await refusal(f, 'a different passphrase of enough length'), 'authentication');
  assert.equal(await refusal(JOURNAL_DOMAIN + flip(body, 40)), 'authentication');
  assert.equal(await refusal(JOURNAL_DOMAIN + flip(body, body.length - 1)), 'authentication');
  assert.equal(await refusal(JOURNAL_DOMAIN + flip(body, 3)), 'authentication');
  assert.equal(await refusal('X' + f.slice(1)), 'prefix');
  assert.equal(await refusal(f.slice(0, -2)), 'authentication');
  assert.equal(await refusal(f.slice(0, JOURNAL_DOMAIN.length + 20)), 'shape');
  assert.equal(await refusal(`${f}\n`), 'shape');
  assert.equal(await refusal(f.toUpperCase()), 'prefix');
});
