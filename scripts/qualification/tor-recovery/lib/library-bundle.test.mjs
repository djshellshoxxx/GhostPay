// node --test scripts/qualification/tor-recovery/lib/library-bundle.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeJournalFixtures } from './fixtures.mjs';
import { loadOpenJournalBackup } from './library-bundle.mjs';
import { oracleOpen } from './journal-oracle.mjs';

test('the application library bundled for Node opens the real export exactly like the node:crypto oracle, and refuses a wrong passphrase', async () => {
  const f = await makeJournalFixtures({ seed: 'bundle-seed' });
  const { openJournalBackup, dispose } = await loadOpenJournalBackup();
  try {
    const fromLibrary = await openJournalBackup(f.files.older, f.passphrase, 2 * 100_000 + 3);
    assert.equal(fromLibrary, await oracleOpen(f.files.older, f.passphrase));
    await assert.rejects(openJournalBackup(f.files.older, `${f.passphrase}x`, 2 * 100_000 + 3));
    await assert.rejects(openJournalBackup(`${f.files.older}\n`, f.passphrase, 2 * 100_000 + 3));
  } finally {
    dispose();
  }
});
