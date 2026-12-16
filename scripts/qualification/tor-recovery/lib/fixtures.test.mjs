// node --test scripts/qualification/tor-recovery/lib/fixtures.test.mjs
// The fixtures are only useful if the repository's own tools accept them, so each one is opened with the matching tool.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decryptKeypairFile, decryptMasterFile, decryptSellerKeystore, wipe } from '../../../recovery/stealth-export-recover.mjs';
import { buildReader, makeJournalFixtures, makeSellerKeystore, makeSpec18Fixtures, makeVectorSellerKeystore, seededHex } from './fixtures.mjs';

test('seededHex is deterministic per seed and label, and differs across both', () => {
  assert.equal(seededHex('s', 'a', 32), seededHex('s', 'a', 32));
  assert.notEqual(seededHex('s', 'a', 32), seededHex('s', 'b', 32));
  assert.notEqual(seededHex('s', 'a', 32), seededHex('t', 'a', 32));
  assert.match(seededHex('s', 'a', 20), /^[0-9a-f]{40}$/);
});

test('the reader build is reproducible: two builds of the same source are byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w3-fix-'));
  try {
    const a = buildReader(join(dir, 'a.html'));
    const b = buildReader(join(dir, 'b.html'));
    assert.equal(a.sha256, b.sha256);
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the real journal exporter yields three distinct authentic files with the documented prefix', async () => {
  const f = await makeJournalFixtures({ seed: 'unit-seed' });
  const prefix = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';
  for (const file of Object.values(f.files)) assert.ok(file.startsWith(prefix) && /^[0-9a-f]+$/.test(file.slice(prefix.length)));
  assert.equal(new Set(Object.values(f.files)).size, 3);
  assert.ok(f.files.newer.length > f.files.older.length && f.files.older.length > f.files.empty.length);
  for (const secret of [f.values.account, f.values.originalHash, f.passphrase]) assert.ok(!Object.values(f.files).some((file) => file.includes(secret.replace(/^0x/, ''))), 'plaintext leaked into an export');
});

test('the keystore codec file opens with the independent recovery decoder at the production cost', async () => {
  const k = await makeSellerKeystore({ seed: 'unit-seed' });
  assert.equal(JSON.parse(k.text).kdfParams.N, 2 ** 17);
  const r = await decryptSellerKeystore(k.text, k.passphrase);
  try {
    assert.equal(r.header.metaAddress, k.meta.metaAddress);
    assert.equal(Buffer.from(r.spendingKey).toString('hex'), k.secrets.spendingKey);
  } finally {
    wipe(r.spendingKey, r.viewingKey);
  }
});

test('spec 18 files from the codec open with the independent recovery decoder; the selected export omits one payment', async () => {
  const s = await makeSpec18Fixtures();
  const all = await decryptKeypairFile(s.files.allDiscovered, s.passphrase, { expectedChainId: s.chainId });
  const some = await decryptKeypairFile(s.files.selected, s.passphrase, { expectedChainId: s.chainId });
  assert.equal(all.payments.length, s.expected.length);
  assert.equal(some.payments.length, s.expected.length - 1);
  assert.ok(!some.payments.some((p) => p.record.stealthAddress === s.omittedFromSelected.stealthAddress));
  const master = await decryptMasterFile(s.files.master, s.passphrase);
  assert.equal(master.header.metaAddress, s.sellerMetaAddress);
  for (const p of [...all.payments, ...some.payments]) wipe(p.privateKey);
  wipe(master.spendingKey, master.viewingKey);
});

test('the vector seller keystore (production cost) restores the same meta-address and keys as the published spec 18 vectors', async () => {
  const k = await makeVectorSellerKeystore();
  assert.equal(JSON.parse(k.text).kdfParams.N, 2 ** 17);
  const r = await decryptSellerKeystore(k.text, k.passphrase);
  try {
    assert.equal(r.header.metaAddress, k.meta.metaAddress);
    assert.equal(`0x${Buffer.from(r.spendingKey).toString('hex')}`, k.secrets.spendingKey);
  } finally {
    wipe(r.spendingKey, r.viewingKey);
  }
});

test('a file labelled all-discovered but holding one of four payments is accepted by the independent decoder (the label is not an inventory)', async () => {
  const s = await makeSpec18Fixtures();
  const label = await decryptKeypairFile(s.files.understated, s.passphrase, { expectedChainId: s.chainId });
  assert.equal(label.header.scope, 'all-discovered');
  assert.equal(label.header.count, 1);
  assert.equal(label.payments.length, 1);
  assert.equal(s.expected.length, 4);
  for (const p of label.payments) wipe(p.privateKey);
});
