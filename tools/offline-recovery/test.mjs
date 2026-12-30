// Run: node --test tools/offline-recovery/test.mjs
// Verifies the standalone offline browser recovery tool against official GhostPay test vectors,
// parity with scripts/recovery/stealth-export-recover.mjs, backup-inventory-v1 verification,
// static security/independence invariants, and deterministic reproducible single-file HTML builds.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, scryptSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

import * as refRecover from '../../scripts/recovery/stealth-export-recover.mjs';
import {
  BACKUP_INVENTORY_DOMAIN,
  BACKUP_INVENTORY_FORMAT,
  BACKUP_INVENTORY_KINDS,
  canonical,
  decryptBackupInventory,
  decryptKeypairFile,
  decryptMasterFile,
  decryptSellerKeystore,
  decryptTagArchive,
  deriveFromAnnouncement,
  deriveStealthPaymentKey,
  detectRecoveryFormat,
  hashBackupBytes,
  inspectBackupInventory,
  inspectKeypairFile,
  inspectMasterFile,
  inspectSellerKeystore,
  inspectTagArchive,
  LIMITS,
  parseAnnouncementJson,
  parsePublicRecord,
  parseRawPrivateKeyText,
  RecoveryError,
  verifyBackupInventory,
  verifyBackupInventoryDigests,
  wipe,
} from './crypto-core.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');

// The production backup-inventory writers and verifier live in the built @ghostpay/ux-vault library (dist/). Only the
// parity tests compare against them, so they are loaded on demand: a checkout whose libraries are not built still runs
// every standalone test, and the parity tests are skipped with the reason printed. A library that is built but broken
// (the entry exists and fails to load) is never skipped: that import error fails the test.
const PRODUCTION_PORTABLE = '@ghostpay/ux-vault/portable';
let productionLoad;
async function importProduction() {
  let entry;
  try {
    entry = fileURLToPath(import.meta.resolve(PRODUCTION_PORTABLE));
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    return { absent: `${PRODUCTION_PORTABLE} cannot be resolved (workspace packages are not installed); run: npm ci --ignore-scripts && npm run build:libs` };
  }
  if (!existsSync(entry)) return { absent: `${PRODUCTION_PORTABLE} is not built (${relative(repoRoot, entry)} is missing); run: npm run build:libs` };
  return { module: await import(PRODUCTION_PORTABLE) };
}

let production;
/** The production module, or undefined after skipping the calling test with a printed reason when it is genuinely absent. */
async function productionOrSkip(t) {
  productionLoad ??= importProduction();
  const loaded = await productionLoad;
  if (loaded.module === undefined) {
    t.skip(loaded.absent);
    return undefined;
  }
  production = loaded.module;
  return production;
}
const K = JSON.parse(readFileSync(resolve(repoRoot, 'test-vectors/seller-keystore-v1.json'), 'utf8'));
const S = JSON.parse(readFileSync(resolve(repoRoot, 'test-vectors/stealth-export.json'), 'utf8'));
const T = JSON.parse(readFileSync(resolve(repoRoot, 'test-vectors/tags.json'), 'utf8'));

const K_PASS = K.passphrase;
const S_PASS = S.passphrase;
const byId = (id) => S.announcements.find((a) => a.id === id);
const hex0x = (b) => `0x${bytesToHex(b)}`;
const editJson = (text, mutate) => {
  const obj = JSON.parse(text);
  mutate(obj);
  return JSON.stringify(obj, null, 2);
};

async function refuses(fn, code) {
  let caught;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught !== undefined, `expected RecoveryError(${code}), got success`);
  assert.equal(caught instanceof RecoveryError, true, `expected RecoveryError, got ${caught?.name}: ${caught?.message}`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code}`);
}

/** Independently seals a ghostpay-backup-inventory-v1 JSON file using only WebCrypto + noble scrypt. */
async function sealBackupInventory({
  sessionProfile = 'tor-ephemeral',
  createdAt = '2026-12-17T00:00:00Z',
  entries,
  notes,
  passphrase = S_PASS,
  N = 16384,
  r = 8,
  p = 1,
  saltHex = '0x101112131415161718191a1b1c1d1e1f',
  ivHex = '0x202122232425262728292a2b',
  overrideBodyText,
}) {
  const header = {
    format: BACKUP_INVENTORY_FORMAT,
    version: 1,
    sessionProfile,
    createdAt,
    count: entries.length,
    kdf: { name: 'scrypt', N, r, p, dkLen: 32, salt: saltHex },
    cipher: { name: 'AES-256-GCM', iv: ivHex, tagLength: 128 },
  };
  const bodyObj = notes === undefined ? { entries } : { entries, notes };
  const bodyText = overrideBodyText ?? canonical(bodyObj);
  const aad = utf8ToBytes(`${BACKUP_INVENTORY_DOMAIN}\n${canonical(header)}`);
  const passBytes = utf8ToBytes(passphrase.normalize('NFKC'));
  const salt = hexToBytes(saltHex.slice(2));
  const iv = hexToBytes(ivHex.slice(2));
  const rawKey = await scryptAsync(passBytes, salt, { N, r, p, dkLen: 32, maxmem: 2 ** 29 });
  const cryptoKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      cryptoKey,
      utf8ToBytes(bodyText),
    ),
  );
  wipe(passBytes, rawKey);
  return JSON.stringify({ ...header, ciphertext: hex0x(ct) }, null, 2);
}

// --- 1. Independence & static security invariants ------------------------------------------------------------------

test('independence: crypto-core.ts and app.ts import zero @ghostpay/* and zero node:* modules', () => {
  const coreSrc = readFileSync(join(here, 'crypto-core.ts'), 'utf8');
  const appSrc = readFileSync(join(here, 'app.ts'), 'utf8');

  const getImports = (src) => [
    ...[...src.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]),
    ...[...src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
  ];

  const coreImports = getImports(coreSrc);
  assert.ok(coreImports.length > 0, 'crypto-core.ts must have noble imports');
  for (const spec of coreImports) {
    assert.match(
      spec,
      /^(?:@noble\/curves\/secp256k1\.js|@noble\/hashes\/(?:scrypt|sha3|sha2|utils)\.js)$/,
      `forbidden import in crypto-core.ts: ${spec}`,
    );
  }
  assert.doesNotMatch(coreSrc, /@ghostpay\/|node:|Buffer\.|\bdocument\b|\bwindow\b/);

  const appImports = getImports(appSrc);
  assert.ok(appImports.length > 0, 'app.ts must import crypto-core.ts');
  for (const spec of appImports) {
    assert.match(
      spec,
      /^(?:\.\/crypto-core\.ts|@noble\/hashes\/utils\.js)$/,
      `forbidden import in app.ts: ${spec}`,
    );
  }
  assert.doesNotMatch(appSrc, /@ghostpay\/|node:/);
  assert.doesNotMatch(appSrc, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function/);
  assert.doesNotMatch(appSrc, /\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b|document\.cookie/);
  assert.doesNotMatch(appSrc, /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|navigator\.sendBeacon/);
  assert.doesNotMatch(appSrc, /\.style\./, 'app.ts must not mutate element.style under strict hash CSP');
});

// --- 2. Seller Keystore v1 (test-vectors/seller-keystore-v1.json + parity) -----------------------------------------

test('seller-keystore-v1: decrypts valid & otherSeller, hides & wipes signingKey, supports NFKC & single BOM', async () => {
  const res = await decryptSellerKeystore(K.files.valid.text, K_PASS);
  try {
    assert.equal(res.header.metaAddress, K.seller.metaAddress);
    assert.equal(res.header.signer, K.seller.signer);
    assert.equal(res.header.spendingPublicKey, S.seller.spendingPublicKey);
    assert.equal(res.header.viewingPublicKey, S.seller.viewingPublicKey);
    assert.equal(hex0x(res.spendingKey), K.seller.spendingPrivateKey);
    assert.equal(hex0x(res.viewingKey), K.seller.viewingPrivateKey);
    assert.equal('signingKey' in res, false, 'invoice-signing key must never be returned');
    assert.equal(typeof res.wipe, 'function');
  } finally {
    res.wipe();
  }
  assert.equal(res.spendingKey.every((b) => b === 0), true, 'wipe() must zero spendingKey');
  assert.equal(res.viewingKey.every((b) => b === 0), true, 'wipe() must zero viewingKey');

  // otherSeller vector
  const other = await decryptSellerKeystore(K.files.otherSeller.text, K_PASS);
  try {
    assert.equal(other.header.metaAddress, K.otherSeller.metaAddress);
    assert.equal(hex0x(other.spendingKey), K.otherSeller.spendingPrivateKey);
    assert.equal(hex0x(other.viewingKey), K.otherSeller.viewingPrivateKey);
  } finally {
    other.wipe();
  }

  // NFKC spelling
  const nfkc = await decryptSellerKeystore(K.files.valid.text, K.nfkcSpelling);
  try {
    assert.equal(hex0x(nfkc.spendingKey), K.seller.spendingPrivateKey);
  } finally {
    nfkc.wipe();
  }

  // Single leading UTF-8 BOM (string and Uint8Array) accepted; double BOM refused
  const withBomStr = `\uFEFF${K.files.valid.text}`;
  const bomRes1 = await decryptSellerKeystore(withBomStr, K_PASS);
  assert.equal(hex0x(bomRes1.spendingKey), K.seller.spendingPrivateKey);
  bomRes1.wipe();

  const rawBytes = utf8ToBytes(K.files.valid.text);
  const bomBytes = new Uint8Array(3 + rawBytes.length);
  bomBytes.set([0xef, 0xbb, 0xbf], 0);
  bomBytes.set(rawBytes, 3);
  const bomRes2 = await decryptSellerKeystore(bomBytes, K_PASS);
  assert.equal(hex0x(bomRes2.viewingKey), K.seller.viewingPrivateKey);
  bomRes2.wipe();

  await refuses(() => inspectSellerKeystore(`\uFEFF\uFEFF${K.files.valid.text}`), 'invalidFile');

  // expectedMetaAddress option (checked before KDF)
  assert.doesNotThrow(() => inspectSellerKeystore(K.files.valid.text, { expectedMetaAddress: K.seller.metaAddress }));
  await refuses(
    () => decryptSellerKeystore(K.files.valid.text, 'wrong-pass-not-even-used', { expectedMetaAddress: K.otherSeller.metaAddress }),
    'wrongMetaAddress',
  );
});

test('seller-keystore-v1: all 26 invalid vectors refused with exact documented error code and parity with reference CLI', async () => {
  assert.equal(K.invalid.length, 26);
  for (const v of K.invalid) {
    const pass = v.passphrase ?? K_PASS;
    await refuses(() => decryptSellerKeystore(v.text, pass), v.reference);
    // Parity check with scripts/recovery/stealth-export-recover.mjs
    let refCode;
    try {
      const r = await refRecover.decryptSellerKeystore(v.text, pass);
      refRecover.wipe(r.spendingKey, r.viewingKey);
    } catch (e) {
      refCode = e.code;
    }
    assert.equal(refCode, v.reference, `parity mismatch on ${v.id}`);
  }
});

// --- 3. Spec 18 Stealth Formats (test-vectors/stealth-export.json + parity) ----------------------------------------

test('spec-18: public record, single keypair, bulk archive, master backup, raw key + parity', async () => {
  // Public record
  const pub = parsePublicRecord(S.files.public.text);
  const a1 = byId(S.files.public.announcement);
  assert.equal(pub.stealthAddress, a1.expected.stealthAddress);
  assert.equal(pub.publicKey.value, a1.expected.publicKey);
  assert.deepEqual(pub, refRecover.parsePublicRecord(S.files.public.text));
  await refuses(() => parsePublicRecord(`\uFEFF${S.files.public.text}`), 'invalidFile');
  await refuses(() => parsePublicRecord(editJson(S.files.public.text, (o) => { o.publicKey.value = byId('a2').expected.publicKey; })), 'keyDoesNotMatch');
  await refuses(() => parsePublicRecord(editJson(S.files.public.text, (o) => { o.stealthAddress = o.stealthAddress.toLowerCase(); })), 'invalidFile');
  await refuses(() => parsePublicRecord(editJson(S.files.public.text, (o) => { o.version = 2; })), 'unsupportedVersion');
  await refuses(() => parsePublicRecord(editJson(S.files.public.text, (o) => { o.format = 'ghostpay-stealth-public-v2'; })), 'unsupportedVersion');
  await refuses(() => parsePublicRecord(editJson(S.files.public.text, (o) => { o.schemeId = 2; })), 'unsupportedScheme');
  await refuses(() => parsePublicRecord(S.files.public.text + ' '.repeat(LIMITS.publicRecordBytes)), 'tooLarge');

  // Single keypair
  const single = await decryptKeypairFile(S.files.single.text, S_PASS, { expectedChainId: S.chainId });
  const refSingle = await refRecover.decryptKeypairFile(S.files.single.text, S_PASS, { expectedChainId: S.chainId });
  try {
    assert.equal(single.header.scope, 'single');
    assert.equal(single.header.count, 1);
    assert.equal(hex0x(single.payments[0].privateKey), a1.expected.privateKey);
    assert.equal(hex0x(single.payments[0].privateKey), hex0x(refSingle.payments[0].privateKey));
  } finally {
    single.wipe();
    refRecover.wipe(...refSingle.payments.map((p) => p.privateKey));
  }
  assert.equal(single.payments[0].privateKey.every((b) => b === 0), true);
  await refuses(() => decryptKeypairFile(S.files.single.text, S_PASS, { expectedChainId: 1 }), 'wrongChain');
  await refuses(() => inspectKeypairFile(editJson(S.files.archive.text, (o) => { o.payments[1] = o.payments[0]; })), 'duplicate');
  await refuses(() => inspectKeypairFile(editJson(S.files.archive.text, (o) => { o.payments = [o.payments[1], o.payments[0], o.payments[2]]; })), 'invalidFile');

  // Bulk archive
  const archive = await decryptKeypairFile(S.files.archive.text, S_PASS);
  const refArchive = await refRecover.decryptKeypairFile(S.files.archive.text, S_PASS);
  try {
    assert.equal(archive.header.count, 3);
    assert.deepEqual(
      archive.payments.map((p) => [p.record.stealthAddress, hex0x(p.privateKey)]),
      refArchive.payments.map((p) => [p.record.stealthAddress, hex0x(p.privateKey)]),
    );
  } finally {
    archive.wipe();
    refRecover.wipe(...refArchive.payments.map((p) => p.privateKey));
  }

  // Master backup
  const master = await decryptMasterFile(S.files.master.text, S_PASS, { expectedMetaAddress: S.seller.metaAddress });
  const refMaster = await refRecover.decryptMasterFile(S.files.master.text, S_PASS);
  try {
    assert.equal(hex0x(master.spendingKey), S.seller.spendingPrivateKey);
    assert.equal(hex0x(master.viewingKey), S.seller.viewingPrivateKey);
    assert.equal(hex0x(master.spendingKey), hex0x(refMaster.spendingKey));
    assert.equal(hex0x(master.viewingKey), hex0x(refMaster.viewingKey));
  } finally {
    master.wipe();
    refRecover.wipe(refMaster.spendingKey, refMaster.viewingKey);
  }
  assert.equal(master.spendingKey.every((b) => b === 0), true);
  await refuses(() => inspectMasterFile(S.files.master.text, { expectedMetaAddress: K.otherSeller.metaAddress }), 'wrongMetaAddress');

  // Raw private key text
  const raw = parseRawPrivateKeyText(S.files.rawPrivateKey.text);
  try {
    assert.equal(raw.chainId, S.chainId);
    assert.equal(raw.stealthAddress, a1.expected.stealthAddress);
    assert.equal(hex0x(raw.privateKey), a1.expected.privateKey);
  } finally {
    raw.wipe();
  }
  assert.equal(raw.privateKey.every((b) => b === 0), true);
  await refuses(() => parseRawPrivateKeyText(S.files.rawPrivateKey.text.replace(a1.expected.stealthAddress, byId('a2').expected.stealthAddress)), 'keyDoesNotMatch');
});

test('spec-18: all 10 invalid vectors refused with exact documented error code and parity with reference CLI', async () => {
  assert.equal(S.invalid.length, 10);
  for (const bad of S.invalid) {
    const pass = bad.passphrase ?? S_PASS;
    const run = bad.format === 'keypair'
      ? () => decryptKeypairFile(bad.text, pass)
      : () => decryptMasterFile(bad.text, pass);
    await refuses(run, bad.error);

    let refCode;
    try {
      if (bad.format === 'keypair') {
        const r = await refRecover.decryptKeypairFile(bad.text, pass);
        refRecover.wipe(...r.payments.map((p) => p.privateKey));
      } else {
        const r = await refRecover.decryptMasterFile(bad.text, pass);
        refRecover.wipe(r.spendingKey, r.viewingKey);
      }
    } catch (e) {
      refCode = e.code;
    }
    assert.equal(refCode, bad.error, `parity mismatch on ${bad.id}`);
  }
});

// --- 4. Offline ERC-5564 scheme-1 stealth payment key derivation ---------------------------------------------------

test('offline derivation: derives all 4 vector announcements from Seller Keystore v1 & Master v1 + fails closed on mismatch', async () => {
  const seller = await decryptSellerKeystore(K.files.valid.text, K_PASS);
  const master = await decryptMasterFile(S.files.master.text, S_PASS);
  const other = await decryptSellerKeystore(K.files.otherSeller.text, K_PASS);
  try {
    for (const a of S.announcements) {
      const d1 = deriveStealthPaymentKey(seller, a.announcement);
      const d2 = deriveStealthPaymentKey(master, a.announcement);
      const refD = refRecover.deriveFromAnnouncement(seller, a.announcement);
      try {
        assert.equal(d1.owned, true);
        assert.equal(d1.stealthAddress, a.expected.stealthAddress);
        assert.equal(d1.publicKey, a.expected.publicKey);
        assert.equal(d1.derivedViewTag, a.expected.derivedViewTag);
        assert.equal(d1.announcedViewTag, a.expected.announcedViewTag);
        assert.equal(d1.viewTagMatches, a.expected.tagMatches);
        assert.equal(hex0x(d1.privateKey), a.expected.privateKey);
        assert.equal(hex0x(d2.privateKey), a.expected.privateKey);
        assert.equal(hex0x(refD.privateKey), a.expected.privateKey);
      } finally {
        d1.wipe();
        d2.wipe();
        refRecover.wipe(refD.privateKey);
      }
      assert.equal(d1.privateKey.every((b) => b === 0), true);

      // Foreign seller fails closed with notOwned in deriveStealthPaymentKey, owned: false in deriveFromAnnouncement
      await refuses(() => deriveStealthPaymentKey(other, a.announcement), 'notOwned');
      const foreign = deriveFromAnnouncement(other, a.announcement);
      assert.equal(foreign.owned, false);
      assert.equal(foreign.privateKey, undefined);
    }

    // Derive directly from ghostpay-stealth-public-v1 record
    const pubRecord = parsePublicRecord(S.files.public.text);
    const fromPub = deriveStealthPaymentKey(seller, pubRecord);
    try {
      assert.equal(fromPub.stealthAddress, byId('a1').expected.stealthAddress);
      assert.equal(hex0x(fromPub.privateKey), byId('a1').expected.privateKey);
      assert.equal(fromPub.announcedViewTag, '0x20');
      assert.equal(fromPub.viewTagMatches, true);
    } finally {
      fromPub.wipe();
    }

    // Scheme mismatch & malformed announcement fail closed
    await refuses(() => deriveStealthPaymentKey(seller, { ...byId('a1').announcement, schemeId: '2' }), 'unsupportedScheme');
    await refuses(() => deriveStealthPaymentKey(seller, { ...byId('a1').announcement, ephemeralPublicKey: '0x04' }), 'invalidAnnouncement');
  } finally {
    seller.wipe();
    master.wipe();
    other.wipe();
  }
});

// --- 5. Encrypted Tag Archive (.gpa / GPA1, test-vectors/tags.json) ------------------------------------------------

test('tag-archive (.gpa): decrypts all 5 valid vectors and refuses all 12 invalid vectors', async () => {
  assert.equal(T.valid.length, 5);
  for (const v of T.valid) {
    const bytes = hexToBytes(v.archiveHex);
    const info = inspectTagArchive(bytes);
    assert.equal(info.version, 1);
    assert.equal(info.bytes, bytes.byteLength);

    const decoded = await decryptTagArchive(bytes, v.passphrase);
    assert.equal(decoded.createdAt, v.expected.createdAt, v.id);
    assert.equal(decoded.keyVersion, v.expected.keyVersion, v.id);
    assert.deepEqual(decoded.history, v.expected.history, v.id);
    assert.deepEqual(decoded.historyChainIds, Object.keys(v.expected.history).sort(), v.id);
    assert.equal(decoded.records.length, v.expected.records.length, v.id);
    for (let i = 0; i < v.expected.records.length; i++) {
      const exp = v.expected.records[i];
      const got = decoded.records[i];
      assert.equal(got.chainId, exp.chainId);
      assert.equal(got.createdAt, exp.createdAt);
      assert.equal(got.updatedAt, exp.updatedAt);
      assert.equal(got.payload.stealthAddress, exp.payload.stealthAddress.toLowerCase());
      assert.equal(got.payload.announcementId, exp.payload.announcementId.toLowerCase());
      assert.equal(got.payload.logIndex, exp.payload.logIndex);
      assert.equal(got.payload.clientLabel, exp.payload.clientLabel);
      assert.equal(got.payload.invoiceLabel, exp.payload.invoiceLabel);
      assert.equal(got.payload.notes, exp.payload.notes);
    }
  }

  assert.equal(T.invalid.length, 12);
  const errorMap = {
    auth: 'wrongPassphraseOrModified',
    format: 'invalidFile',
    version: 'unsupportedVersion',
  };
  for (const bad of T.invalid) {
    const bytes = hexToBytes(bad.archiveHex);
    await refuses(() => decryptTagArchive(bytes, bad.passphrase), errorMap[bad.error]);
  }
});

test('tag-archive (.gpa): parity with tag-archive-portable.ts for GPA2+, version order, chainId, and history keys', async () => {
  const pass = 'offline-recovery-parity-passphrase';
  const salt = Buffer.alloc(16, 0x11);
  const iv = Buffer.alloc(12, 0x22);
  const key = scryptSync(Buffer.from(pass.normalize('NFKC')), salt, 32, { N: 1 << 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const seal = (doc) => {
    const header = Buffer.concat([Buffer.from([0x47, 0x50, 0x41, 0x31, 1, 14, 8, 1]), salt]);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);
    const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(doc), 'utf8')), cipher.final()]);
    return new Uint8Array(Buffer.concat([header, iv, enc, cipher.getAuthTag()]));
  };
  const validRecord = {
    chainId: 1,
    createdAt: 100,
    updatedAt: 100,
    payload: {
      stealthAddress: `0x${'1'.repeat(40)}`,
      announcementId: `0x${'2'.repeat(64)}:0`,
      logIndex: 0,
      clientLabel: 'label',
    },
  };
  const baseDoc = { version: 1, createdAt: 100, keyVersion: 1, records: [validRecord], history: { '1': '2026-01-01T00:00:00Z' } };

  await refuses(() => inspectTagArchive(new Uint8Array([0x47, 0x50, 0x41, 0x32])), 'unsupportedVersion');
  const oversizedGpa9 = new Uint8Array(LIMITS.tagArchiveBytes + 1);
  oversizedGpa9.set([0x47, 0x50, 0x41, 0x39]);
  await refuses(() => decryptTagArchive(oversizedGpa9, pass), 'unsupportedVersion');
  // A complete GPA1 layout under a later magic is newer too, except the "GPA2" case that vector tags-bad-008 fixes.
  const later = seal(baseDoc);
  later[3] = 0x33;
  await refuses(() => decryptTagArchive(later, pass), 'unsupportedVersion');

  await refuses(() => decryptTagArchive(seal({ version: 2, entries: [] }), pass), 'unsupportedVersion');
  await refuses(() => decryptTagArchive(seal({ ...baseDoc, version: 0 }), pass), 'invalidFile');
  await refuses(() => decryptTagArchive(seal({ ...baseDoc, records: [{ ...validRecord, chainId: 0 }] }), pass), 'invalidFile');
  await refuses(() => decryptTagArchive(seal({ ...baseDoc, history: { '0': '2026-01-01T00:00:00Z' } }), pass), 'invalidFile');
  await refuses(() => decryptTagArchive(seal({ ...baseDoc, history: { '01': '2026-01-01T00:00:00Z' } }), pass), 'invalidFile');

  const ok = await decryptTagArchive(seal(baseDoc), pass);
  assert.equal(ok.records[0].chainId, 1);
  assert.deepEqual(ok.history, { '1': '2026-01-01T00:00:00Z' });
});

// --- 6. Authenticated Encrypted Backup Inventory (ghostpay-backup-inventory-v1) ------------------------------------

test('backup-inventory-v1: open, verify complete/tampered/missing/extra/tor-ephemeral sets, and fail closed on tampering', async () => {
  const keystoreBytes = utf8ToBytes(K.files.valid.text);
  const tagsBytes = hexToBytes(T.valid[0].archiveHex);
  const keypairBytes = utf8ToBytes(S.files.single.text);
  const masterBytes = utf8ToBytes(S.files.master.text);

  const entries = [
    {
      id: '01-keystore',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      sha256: hex0x(sha256(keystoreBytes)),
      byteLength: keystoreBytes.byteLength,
      required: true,
      metaAddress: K.seller.metaAddress,
    },
    {
      id: '02-keypair',
      kind: 'stealth-keypair-v1',
      filename: 'ghostpay-stealth-keypair.json',
      sha256: hex0x(sha256(keypairBytes)),
      byteLength: keypairBytes.byteLength,
      required: true,
      chainId: S.chainId,
    },
    {
      id: '03-tags',
      kind: 'tag-archive-v1',
      filename: 'ghostpay-tags.gpa',
      sha256: hex0x(sha256(tagsBytes)),
      byteLength: tagsBytes.byteLength,
      required: false,
    },
  ];

  const invText = await sealBackupInventory({
    sessionProfile: 'tor-ephemeral',
    entries,
    notes: 'Tor session backup before closing browser',
  });

  const inspected = inspectBackupInventory(invText);
  assert.equal(inspected.header.sessionProfile, 'tor-ephemeral');
  assert.equal(inspected.header.count, 3);

  // The outer size bound alone still permits ciphertext beyond Spec 19's maximum.
  await refuses(() => inspectBackupInventory(editJson(invText, (f) => {
    f.ciphertext = '0x' + '00'.repeat(130_561);
  })), 'invalidFile');
  const opened = await decryptBackupInventory(invText, S_PASS);
  assert.equal(opened.entries.length, 3);
  assert.equal(opened.notes, 'Tor session backup before closing browser');

  // Complete matching set passes
  const passRes = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: keystoreBytes },
    { filename: 'ghostpay-stealth-keypair.json', bytes: keypairBytes },
    { filename: 'ghostpay-tags.gpa', bytes: tagsBytes },
  ]);
  assert.equal(passRes.ok, true);
  assert.equal(passRes.keyBackupRequired, true);
  assert.equal(passRes.hasVerifiedKeyBackup, true);
  assert.deepEqual(passRes.missingRequired, []);
  assert.deepEqual(passRes.tampered, []);
  assert.deepEqual(passRes.extraFiles, []);

  // Tampered single byte in keystore fails closed
  const badKeystore = new Uint8Array(keystoreBytes);
  badKeystore[badKeystore.length - 2] ^= 0x01;
  const tamperRes = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: badKeystore },
    { filename: 'ghostpay-stealth-keypair.json', bytes: keypairBytes },
    { filename: 'ghostpay-tags.gpa', bytes: tagsBytes },
  ]);
  assert.equal(tamperRes.ok, false);
  assert.equal(tamperRes.hasVerifiedKeyBackup, false);
  assert.deepEqual(tamperRes.tampered, ['ghostpay-keystore.json']);
  assert.equal(tamperRes.results[0].status, 'hash-mismatch');

  // Truncated file fails closed with size-mismatch
  const shortKeypair = keypairBytes.slice(0, -1);
  const sizeRes = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: keystoreBytes },
    { filename: 'ghostpay-stealth-keypair.json', bytes: shortKeypair },
  ]);
  assert.equal(sizeRes.ok, false);
  assert.deepEqual(sizeRes.tampered, ['ghostpay-stealth-keypair.json']);
  assert.equal(sizeRes.results[1].status, 'size-mismatch');
  assert.deepEqual(sizeRes.missingOptional, ['ghostpay-tags.gpa']);

  // Missing required file fails closed
  const missingRes = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: keystoreBytes },
  ]);
  assert.equal(missingRes.ok, false);
  assert.deepEqual(missingRes.missingRequired, ['ghostpay-stealth-keypair.json']);

  // Extra file detected and rejected when allowExtraFiles: false
  const extraRes = verifyBackupInventory(
    opened,
    [
      { filename: 'ghostpay-keystore.json', bytes: keystoreBytes },
      { filename: 'ghostpay-stealth-keypair.json', bytes: keypairBytes },
      { filename: 'ghostpay-tags.gpa', bytes: tagsBytes },
      { filename: 'unexpected.json', bytes: utf8ToBytes('{}') },
    ],
    { allowExtraFiles: false },
  );
  assert.equal(extraRes.ok, false);
  assert.deepEqual(extraRes.extraFiles, ['unexpected.json']);

  // tor-ephemeral inventory WITHOUT any seller-keystore-v1 or stealth-master-v1 fails closed
  const noKeyInvText = await sealBackupInventory({
    sessionProfile: 'tor-ephemeral',
    entries: [entries[1]],
  });
  const noKeyOpened = await decryptBackupInventory(noKeyInvText, S_PASS);
  const noKeyRes = verifyBackupInventory(noKeyOpened, [
    { filename: 'ghostpay-stealth-keypair.json', bytes: keypairBytes },
  ]);
  assert.equal(noKeyRes.ok, false);
  assert.equal(noKeyRes.keyBackupRequired, true);
  assert.equal(noKeyRes.hasKeyBackupEntry, false);
  assert.equal(noKeyRes.hasVerifiedKeyBackup, false);

  const override = verifyBackupInventory(noKeyOpened, [
    { filename: 'ghostpay-stealth-keypair.json', bytes: keypairBytes },
  ], { requireKeyBackup: false });
  assert.equal(override.ok, false, 'Tor key backup is mandatory even when callers pass false');

  // tor-ephemeral with stealth-master-v1 passes key backup check
  const masterOnlyInvText = await sealBackupInventory({
    sessionProfile: 'tor-ephemeral',
    entries: [{
      id: '01-master',
      kind: 'stealth-master-v1',
      filename: 'ghostpay-stealth-master.json',
      sha256: hex0x(sha256(masterBytes)),
      byteLength: masterBytes.byteLength,
      required: true,
      metaAddress: S.seller.metaAddress,
    }],
  });
  const masterOnlyOpened = await decryptBackupInventory(masterOnlyInvText, S_PASS);
  const masterOnlyRes = verifyBackupInventory(masterOnlyOpened, [
    { filename: 'ghostpay-stealth-master.json', bytes: masterBytes },
  ]);
  assert.equal(masterOnlyRes.ok, true);
  assert.equal(masterOnlyRes.hasVerifiedKeyBackup, true);

  // Cryptographic & structural refusals
  await refuses(() => decryptBackupInventory(invText, `${S_PASS}x`), 'wrongPassphraseOrModified');
  await refuses(() => decryptBackupInventory(editJson(invText, (o) => { o.sessionProfile = 'standard'; }), S_PASS), 'wrongPassphraseOrModified');
  await refuses(() => inspectBackupInventory(editJson(invText, (o) => { o.version = 2; })), 'unsupportedVersion');
  await refuses(() => inspectBackupInventory(editJson(invText, (o) => { o.format = 'ghostpay-backup-inventory-v2'; })), 'unsupportedVersion');
  await refuses(() => inspectBackupInventory(editJson(invText, (o) => { o.count = 0; })), 'invalidFile');
  await refuses(() => inspectBackupInventory(editJson(invText, (o) => { o.count = 257; })), 'invalidFile');
  await refuses(() => inspectBackupInventory(invText + ' '.repeat(LIMITS.backupInventoryBytes)), 'tooLarge');

  // Path traversal filename in authentic body refused
  const badFilenameInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [{ ...entries[0], filename: '../evil.json' }],
  });
  await refuses(() => decryptBackupInventory(badFilenameInv, S_PASS), 'invalidFile');

  // Unsorted entries in authentic body refused
  const unsortedInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [entries[1], entries[0]],
  });
  await refuses(() => decryptBackupInventory(unsortedInv, S_PASS), 'invalidFile');

  // Duplicate id in authentic body refused
  const dupIdInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [entries[0], { ...entries[1], id: entries[0].id }],
  });
  await refuses(() => decryptBackupInventory(dupIdInv, S_PASS), 'duplicate');
});

// --- 7. Auto-detection helper --------------------------------------------------------------------------------------

test('detectRecoveryFormat: accurately detects every GhostPay recovery format and unsupported versions', async () => {
  const invText = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [{
      id: '01-ks',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      sha256: hex0x(sha256(utf8ToBytes(K.files.valid.text))),
      byteLength: utf8ToBytes(K.files.valid.text).byteLength,
      required: true,
    }],
  });

  assert.equal(detectRecoveryFormat(utf8ToBytes(K.files.valid.text)).format, 'sellerKeystore');
  const bomKs = new Uint8Array(3 + utf8ToBytes(K.files.valid.text).length);
  bomKs.set([0xef, 0xbb, 0xbf], 0);
  bomKs.set(utf8ToBytes(K.files.valid.text), 3);
  assert.equal(detectRecoveryFormat(bomKs).format, 'sellerKeystore');

  assert.equal(detectRecoveryFormat(utf8ToBytes(S.files.public.text)).format, 'public');
  assert.equal(detectRecoveryFormat(utf8ToBytes(S.files.single.text)).format, 'keypair');
  assert.equal(detectRecoveryFormat(utf8ToBytes(S.files.master.text)).format, 'master');
  assert.equal(detectRecoveryFormat(utf8ToBytes(S.files.rawPrivateKey.text)).format, 'rawPrivateKey');
  assert.equal(detectRecoveryFormat(hexToBytes(T.valid[0].archiveHex)).format, 'tagArchive');
  assert.equal(detectRecoveryFormat(utf8ToBytes(invText)).format, 'backupInventory');

  assert.equal(detectRecoveryFormat(utf8ToBytes(editJson(K.files.valid.text, (o) => { o.v = 2; }))).format, 'unsupported');
  assert.equal(detectRecoveryFormat(utf8ToBytes(editJson(S.files.master.text, (o) => { o.format = 'ghostpay-stealth-master-v2'; }))).format, 'unsupported');
  assert.equal(detectRecoveryFormat(hexToBytes(T.invalid.find((x) => x.id === 'tags-bad-008').archiveHex)).format, 'unsupported');
  assert.equal(detectRecoveryFormat(utf8ToBytes('not a ghostpay file')).format, 'unknown');
  assert.equal(detectRecoveryFormat(new Uint8Array(1_048_577)).format, 'tooLarge');
});

// --- 7b. Wrong-tool guidance: the payment attempts journal is not a recovery backup ---------------------------------

// The offline recovery utility cannot import @ghostpay/* (see the independence test), so the journal's fixed v1
// domain is duplicated into crypto-core.ts. Read the authoritative value from the app source and prove the copy.
const journalSource = readFileSync(resolve(repoRoot, 'apps/web/src/lib/attemptJournalPortable.ts'), 'utf8');
const JOURNAL_DOMAIN = /^const DOMAIN = '([^']+)';$/m.exec(journalSource)?.[1];

test('detectRecoveryFormat: a payment attempts journal is recognized as a distinct unsupported format', () => {
  assert.equal(
    JOURNAL_DOMAIN,
    'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.',
    'apps/web journal DOMAIN moved: update the copy in crypto-core.ts and this test together',
  );
  const sample = `${JOURNAL_DOMAIN}${'ab'.repeat(16 + 12 + 16 + 40)}`;
  for (const text of [sample, JOURNAL_DOMAIN, `${sample}\r\n`, `${sample}\n`]) {
    assert.deepEqual(detectRecoveryFormat(utf8ToBytes(text)), {
      format: 'paymentJournal',
      label: 'Encrypted Payment Attempts Journal (not a recovery backup)',
      encrypted: true,
      supported: false,
    });
  }
  // The recovery utility recognizes journals through its 1 MiB window. The journal reader has a larger limit.
  const nearWindow = utf8ToBytes(JOURNAL_DOMAIN + 'a'.repeat(LIMITS.keypairFileBytes - JOURNAL_DOMAIN.length));
  assert.equal(nearWindow.byteLength, LIMITS.keypairFileBytes);
  assert.equal(detectRecoveryFormat(nearWindow).format, 'paymentJournal');
});

test('detectRecoveryFormat: near-miss journal prefixes stay unknown (no wrong-tool guidance for other files)', () => {
  assert.ok(JOURNAL_DOMAIN);
  const near = {
    'wrong version v2': JOURNAL_DOMAIN.replace('.v1.', '.v2.'),
    'wrong version v10': JOURNAL_DOMAIN.replace('.v1.', '.v10.'),
    'missing trailing dot': JOURNAL_DOMAIN.slice(0, -1),
    'truncated': JOURNAL_DOMAIN.slice(0, 30),
    'leading space': ` ${JOURNAL_DOMAIN}abcd`,
    'leading newline': `\n${JOURNAL_DOMAIN}abcd`,
    'extra leading char': `x${JOURNAL_DOMAIN}abcd`,
    'upper-cased': JOURNAL_DOMAIN.toUpperCase(),
    'changed scrypt cost': JOURNAL_DOMAIN.replace('131072', '262144'),
    'changed cipher': JOURNAL_DOMAIN.replace('aes-256-gcm', 'aes-128-gcm'),
  };
  for (const [name, text] of Object.entries(near)) {
    const detected = detectRecoveryFormat(utf8ToBytes(`${text}${'ab'.repeat(8)}`));
    assert.equal(detected.format, 'unknown', name);
    assert.equal(detected.supported, false, name);
  }
  // A single BOM is accepted for seller keystores only, and the reader refuses a BOM-prefixed journal, so pointing
  // at the reader would be wrong. Non-ASCII input stays unknown. The size limit takes precedence over detection.
  const bom = (text) => Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8ToBytes(text)]);
  assert.equal(detectRecoveryFormat(bom(`${JOURNAL_DOMAIN}abcd`)).format, 'unknown');
  assert.equal(detectRecoveryFormat(utf8ToBytes(`${JOURNAL_DOMAIN}ab\u00e9d`)).format, 'unknown');
  const oversize = utf8ToBytes(JOURNAL_DOMAIN + 'a'.repeat(LIMITS.keypairFileBytes - JOURNAL_DOMAIN.length + 1));
  const oversizeDetected = detectRecoveryFormat(oversize);
  assert.equal(oversizeDetected.format, 'tooLarge');
  assert.equal(oversizeDetected.supported, false);
});

test('detectRecoveryFormat: journal prefix parity with apps/web and no regression for the existing JSON formats', () => {
  assert.ok(JOURNAL_DOMAIN);
  // The same string the application writes must be what the utility recognizes, byte for byte.
  assert.equal(detectRecoveryFormat(utf8ToBytes(`${JOURNAL_DOMAIN}00`)).format, 'paymentJournal');
  assert.notEqual(detectRecoveryFormat(utf8ToBytes(`${JOURNAL_DOMAIN.slice(0, -2)}x.00`)).format, 'paymentJournal');
  // The journal check must not shadow any file the utility already opens.
  assert.equal(detectRecoveryFormat(utf8ToBytes(K.files.valid.text)).format, 'sellerKeystore');
  assert.equal(detectRecoveryFormat(utf8ToBytes(S.files.single.text)).format, 'keypair');
  assert.equal(detectRecoveryFormat(utf8ToBytes(S.files.rawPrivateKey.text)).format, 'rawPrivateKey');
});

test('app.ts: a recognized payment journal gets one fixed wrong-tool message and no passphrase prompt', () => {
  const appSrc = readFileSync(join(here, 'app.ts'), 'utf8');
  for (const fragment of [
    "'wrongTool: this is an encrypted payment attempts journal, not a recovery backup. '",
    "'Open it with the offline payment journal reader. A missing record cannot show that a payment failed.'",
  ]) assert.ok(appSrc.includes(fragment), `fixed journal message missing from app.ts: ${fragment}`);
  assert.match(appSrc, /detected\.format === 'paymentJournal'/);
  // Fixed string only: it must not interpolate file contents, names or parser errors.
  assert.doesNotMatch(appSrc, /wrongTool[^\n]*\$\{/);
  assert.equal(appSrc.split('wrongTool:').length - 1, 1);
});

// --- 8. Deterministic reproducible single-file HTML build ----------------------------------------------------------

test('build.mjs: produces byte-identical deterministic HTML with valid strict SHA-256 CSP and no external URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-offline-recovery-build-'));
  try {
    const out1 = join(dir, 'recovery-1.html');
    const out2 = join(dir, 'recovery-2.html');
    const buildScript = join(here, 'build.mjs');

    const r1 = spawnSync(process.execPath, [buildScript, out1], { encoding: 'utf8' });
    assert.equal(r1.status, 0, `build 1 failed: ${r1.stderr}`);
    const r2 = spawnSync(process.execPath, [buildScript, out2], { encoding: 'utf8' });
    assert.equal(r2.status, 0, `build 2 failed: ${r2.stderr}`);

    // Refuses to overwrite existing file (flag: 'wx')
    const rOverwrite = spawnSync(process.execPath, [buildScript, out1], { encoding: 'utf8' });
    assert.notEqual(rOverwrite.status, 0, 'build.mjs must refuse to overwrite an existing file');

    const html1 = readFileSync(out1, 'utf8');
    const html2 = readFileSync(out2, 'utf8');
    assert.equal(html1, html2, 'two consecutive builds must be byte-identical');
    const sha1 = createHash('sha256').update(html1, 'utf8').digest('hex');
    const sha2 = createHash('sha256').update(html2, 'utf8').digest('hex');
    assert.equal(sha1, sha2);

    // Parse as HTML so case and attributes have browser semantics. The default DOM
    // does not execute code or fetch external resources.
    const document = new JSDOM(html1).window.document;
    function inlineSource(name) {
      const elements = document.querySelectorAll(name);
      assert.equal(elements.length, 1, `expected one inline ${name}`);
      const element = elements[0];
      assert.equal(element.attributes.length, 0, `${name} must have no attributes`);
      assert.ok(element.textContent.trim(), `inline ${name} must not be empty`);
      return element.textContent;
    }
    const style = inlineSource('style');
    const script = inlineSource('script');
    const styleHash = createHash('sha256').update(style, 'utf8').digest('base64');
    const scriptHash = createHash('sha256').update(script, 'utf8').digest('base64');
    const expectedCsp = `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${styleHash}'; connect-src 'none'; form-action 'none'; base-uri 'none'`;
    const policies = document.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]');
    assert.equal(policies.length, 1);
    assert.equal(policies[0].getAttribute('content'), expectedCsp);
    assert.ok(
      html1.includes(`<meta http-equiv="Content-Security-Policy" content="${expectedCsp}">`),
      `CSP meta mismatch; expected:\n${expectedCsp}`,
    );

    // Safety checks on built single-file artifact
    assert.doesNotMatch(script, /<\/script/i, 'script body must not contain </script');
    assert.doesNotMatch(html1, /https?:\/\/|wss?:\/\//i, 'offline HTML must not contain external URLs');
    assert.doesNotMatch(html1, /\.innerHTML\s*=|\.outerHTML\s*=/, 'offline HTML must not contain innerHTML/outerHTML assignments');
    assert.doesNotMatch(html1, /@ghostpay\//, 'offline HTML must not reference @ghostpay/* packages');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 8b. Shared offline bundle guard (network, storage and worker APIs) -------------------------------------------

const GUARD_PATH = resolve(repoRoot, 'tools/offline-bundle-guard.mjs');
const GUARD_APIS = [
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'importScripts', 'Worker', 'SharedWorker',
  'serviceWorker', 'RTCPeerConnection', 'WebTransport', 'BroadcastChannel', 'localStorage', 'sessionStorage',
  'indexedDB', 'caches', 'document.cookie', 'dynamic import(', 'external URL', '</script',
];
// One sample that must be refused and one lookalike that must pass, per forbidden API.
const GUARD_SAMPLES = {
  fetch: ['fetch("/x")', 'prefetched = refetch + fetched'],
  XMLHttpRequest: ['new XMLHttpRequest()', 'XMLHttpRequestLike'],
  WebSocket: ['new WebSocket(u)', 'MyWebSocketLike'],
  EventSource: ['new EventSource(u)', 'xEventSource'],
  sendBeacon: ['navigator.sendBeacon(u)', 'sendBeaconCount'],
  importScripts: ['importScripts("a.js")', 'importScriptsList'],
  Worker: ['new Worker(u)', 'const myWorker = 1; Workers = 2'],
  SharedWorker: ['new SharedWorker(u)', 'SharedWorkers'],
  serviceWorker: ['navigator.serviceWorker.register(u)', 'serviceWorkers'],
  RTCPeerConnection: ['new RTCPeerConnection()', 'RTCPeerConnections'],
  WebTransport: ['new WebTransport(u)', 'WebTransports'],
  BroadcastChannel: ['new BroadcastChannel("c")', 'BroadcastChannels'],
  localStorage: ['localStorage.setItem("a","b")', 'localStorages'],
  sessionStorage: ['sessionStorage.getItem("a")', 'sessionStorages'],
  indexedDB: ['indexedDB.open("d")', 'indexedDBs'],
  caches: ['caches.open("c")', 'cachesSize + recaches'],
  'document.cookie': ['document.cookie="a=b"; window.document .cookie', 'document.cookies; mydocument.cookie'],
  'dynamic import(': ['import("./x.js"); (0,import ("y"))', 'obj.import(1); reimport(2); x.import (3)'],
  'external URL': ['u="https://example.com"; v="WSS://x"; w="http://y"; z="ws://z"', 'the "https" scheme; "http:" alone'],
  '</script': ['s="</script>"; t="</SCRIPT "', 's="<\\/script>"'],
};

test('offline-bundle-guard: refuses every network, storage and worker API and accepts lookalikes', async () => {
  const guard = await import(pathToFileURL(GUARD_PATH).href);
  assert.equal(typeof guard.assertOfflineBundle, 'function');
  assert.deepEqual(Object.keys(GUARD_SAMPLES).sort(), [...GUARD_APIS].sort(), 'sample table must cover every forbidden API');
  assert.deepEqual(guard.OFFLINE_BUNDLE_RULES.map((rule) => rule.name).sort(), [...GUARD_APIS].sort());
  const lookalikes = [];
  for (const [api, [positive, negative]] of Object.entries(GUARD_SAMPLES)) {
    assert.throws(
      () => guard.assertOfflineBundle(`var a=1;${positive};var b=2;`, 'sample bundle'),
      (error) => error instanceof Error && error.message.includes('sample bundle') && error.message.includes(api),
      `${api}: positive sample must be refused with the label and API name`,
    );
    assert.doesNotThrow(() => guard.assertOfflineBundle(negative, 'sample bundle'), `${api}: lookalike must pass`);
    lookalikes.push(negative);
  }
  assert.doesNotThrow(() => guard.assertOfflineBundle(lookalikes.join(';\n'), 'all lookalikes'));
  assert.doesNotThrow(() => guard.assertOfflineBundle('', 'empty'));
  assert.throws(() => guard.assertOfflineBundle(undefined, 'bad'), /must be a string/);
  assert.throws(() => guard.assertOfflineBundle(Buffer.from('fetch'), 'bad'), /must be a string/);
  assert.throws(() => guard.assertOfflineBundle('ok', ''), /label/);
  // The refusal never echoes bundle contents, only the label and the API name.
  assert.throws(() => guard.assertOfflineBundle('fetch("SECRET-CONTEXT-1234")', 'x'), (error) => !error.message.includes('SECRET-CONTEXT'));
});

test('offline builders: both call the shared guard and pin the ES2022 target', () => {
  for (const file of ['tools/offline-recovery/build.mjs', 'tools/payment-journal-reader/build.mjs']) {
    const source = readFileSync(resolve(repoRoot, file), 'utf8');
    assert.match(source, /import\s*\{[^}]*\bassertOfflineBundle\b[^}]*\}\s*from\s*'(?:\.\.\/offline-bundle-guard\.mjs)'/, `${file} must import the guard`);
    assert.match(source, /\bassertOfflineBundle\(\s*(?:bundleCode|script)\s*,\s*'[^']+'\s*\)/, `${file} must scan the final script`);
    assert.match(source, /\btarget:\s*'es2022'/, `${file} must pin build.target to es2022`);
  }
  assert.doesNotMatch(readFileSync(GUARD_PATH, 'utf8'), /^\s*import\b/m, 'the guard must stay dependency free');
});

test('offline builders: reject flag-like destinations before writing a file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-offline-destination-'));
  try {
    for (const tool of ['offline-recovery', 'payment-journal-reader']) {
      const script = resolve(repoRoot, 'tools', tool, 'build.mjs');
      const run = spawnSync(process.execPath, [script, '--output.html'], { cwd: dir, encoding: 'utf8' });
      assert.notEqual(run.status, 0, tool);
      assert.match(run.stderr, /Usage:/, tool);
      assert.equal(existsSync(join(dir, '--output.html')), false, tool);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offline builders: built recovery utility and journal reader pass the guard and rebuild byte-identically', async () => {
  const guard = await import(pathToFileURL(GUARD_PATH).href);
  const dir = mkdtempSync(join(tmpdir(), 'gp-offline-guard-build-'));
  try {
    const scriptOf = (html) => {
      const document = new JSDOM(html).window.document;
      const scripts = document.querySelectorAll('script');
      assert.equal(scripts.length, 1);
      return scripts[0].textContent;
    };
    for (const tool of ['offline-recovery', 'payment-journal-reader']) {
      const outputs = [1, 2].map((n) => {
        const out = join(dir, `${tool}-${String(n)}.html`);
        const run = spawnSync(process.execPath, [resolve(repoRoot, 'tools', tool, 'build.mjs'), out], { encoding: 'utf8' });
        assert.equal(run.status, 0, `${tool} build ${String(n)} failed: ${run.stderr}`);
        return readFileSync(out, 'utf8');
      });
      assert.equal(outputs[0], outputs[1], `${tool}: two consecutive builds must be byte-identical`);
      assert.doesNotThrow(() => guard.assertOfflineBundle(scriptOf(outputs[0]), tool), `${tool} bundle must pass the guard`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 9. Security Review Regressions (H2, M1, M2, M3, M4, L2, I1) ---------------------------------------------------

test('H2 & L2: shared filenames, two-pass matching, duplicate inputs, cross-entry metaAddress conflict, and filename-free reasons', async () => {
  const ksBytes = utf8ToBytes(K.files.valid.text);
  const kp1Bytes = utf8ToBytes(S.files.single.text);
  const kp2Bytes = utf8ToBytes(S.files.archive.text);

  // Two entries sharing the exact same fixed secret-free filename (ghostpay-stealth-keypairs.json)
  const sharedInvText = await sealBackupInventory({
    sessionProfile: 'tor-ephemeral',
    entries: [
      {
        id: '01-keystore',
        kind: 'seller-keystore-v1',
        filename: 'ghostpay-keystore.json',
        sha256: hex0x(sha256(ksBytes)),
        byteLength: ksBytes.byteLength,
        required: true,
        metaAddress: K.seller.metaAddress,
      },
      {
        id: '02-kp-first',
        kind: 'stealth-keypair-v1',
        filename: 'ghostpay-stealth-keypairs.json',
        sha256: hex0x(sha256(kp1Bytes)),
        byteLength: kp1Bytes.byteLength,
        required: true,
        chainId: S.chainId,
      },
      {
        id: '03-kp-second',
        kind: 'stealth-keypair-v1',
        filename: 'ghostpay-stealth-keypairs.json',
        sha256: hex0x(sha256(kp2Bytes)),
        byteLength: kp2Bytes.byteLength,
        required: true,
        chainId: 84532,
      },
    ],
  });

  // decryptBackupInventory MUST allow shared filenames with unique ascending ids
  const opened = await decryptBackupInventory(sharedInvText, S_PASS);
  assert.equal(opened.entries.length, 3);

  // Pass 1 matches both shared-filename files by exact (filename, sha256, byteLength) in reverse input order
  const allMatch = verifyBackupInventory(opened, [
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp2Bytes },
    { filename: 'ghostpay-keystore.json', bytes: ksBytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp1Bytes },
  ]);
  assert.equal(allMatch.ok, true);
  assert.deepEqual(allMatch.duplicateInputs, []);
  assert.equal(allMatch.results.every((r) => r.status === 'verified'), true);

  const repeated = verifyBackupInventory(opened, [
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp1Bytes },
    { filename: 'ghostpay-keystore.json', bytes: ksBytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp1Bytes },
  ]);
  assert.equal(repeated.ok, false);
  assert.deepEqual(repeated.duplicateInputs, ['ghostpay-stealth-keypairs.json']);
  await refuses(() => verifyBackupInventory(opened, [{ filename: '../backup', bytes: ksBytes }]), 'invalidFile');

  // Digest API matches verifyBackupInventory identically
  const digestMatch = verifyBackupInventoryDigests(opened, [
    { filename: 'ghostpay-stealth-keypairs.json', ...hashBackupBytes(kp2Bytes) },
    { filename: 'ghostpay-keystore.json', ...hashBackupBytes(ksBytes) },
    { filename: 'ghostpay-stealth-keypairs.json', ...hashBackupBytes(kp1Bytes) },
  ]);
  assert.deepEqual(digestMatch, allMatch);

  // Only second shared file provided -> entry 3 verified in Pass 1, entry 2 missing (NOT falsely hash-mismatch)
  const partialShared = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: ksBytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp2Bytes },
  ]);
  assert.equal(partialShared.ok, false);
  assert.equal(partialShared.results[1].status, 'missing');
  assert.equal(partialShared.results[2].status, 'verified');

  // One matching + one tampered shared file -> Pass 1 verifies match, Pass 2 flags unmatched entry tampered
  const badKp2 = new Uint8Array(kp2Bytes);
  badKp2[badKp2.length - 3] ^= 0x01;
  const tamperedShared = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: ksBytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp1Bytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: badKp2 },
  ]);
  assert.equal(tamperedShared.ok, false);
  assert.equal(tamperedShared.results[1].status, 'verified');
  assert.equal(tamperedShared.results[2].status, 'hash-mismatch');

  // Unlisted duplicate filenames MUST fail ok even when allowExtraFiles is true (default)
  const dupExtra = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: ksBytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp1Bytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp2Bytes },
    { filename: 'rogue-dup.json', bytes: utf8ToBytes('{}') },
    { filename: 'rogue-dup.json', bytes: utf8ToBytes('{}') },
  ]);
  assert.equal(dupExtra.ok, false);
  assert.deepEqual(dupExtra.duplicateInputs, ['rogue-dup.json']);
  assert.ok(dupExtra.reasons.length > 0);
  // L2: reasons must never embed raw OS/input filenames
  for (const reason of dupExtra.reasons) {
    assert.equal(reason.includes('rogue-dup.json'), false, `reason leaked raw filename: ${reason}`);
  }
  for (const reason of partialShared.reasons) {
    assert.equal(reason.includes('ghostpay-stealth-keypairs.json'), false, `reason leaked raw filename: ${reason}`);
  }

  // Single-entry duplicate filename fails closed and does not verify key backup
  const dupKs = verifyBackupInventory(opened, [
    { filename: 'ghostpay-keystore.json', bytes: ksBytes },
    { filename: 'ghostpay-keystore.json', bytes: ksBytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp1Bytes },
    { filename: 'ghostpay-stealth-keypairs.json', bytes: kp2Bytes },
  ]);
  assert.equal(dupKs.ok, false);
  assert.equal(dupKs.hasVerifiedKeyBackup, false);
  assert.deepEqual(dupKs.duplicateInputs, ['ghostpay-keystore.json']);

  // Cross-entry metaAddress conflict fails closed EVEN without options.expectedMetaAddress
  const otherKsBytes = utf8ToBytes(K.files.otherSeller.text);
  const conflictMetaInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [
      {
        id: '01-seller-a',
        kind: 'seller-keystore-v1',
        filename: 'keystore-a.json',
        sha256: hex0x(sha256(ksBytes)),
        byteLength: ksBytes.byteLength,
        required: true,
        metaAddress: K.seller.metaAddress,
      },
      {
        id: '02-seller-b',
        kind: 'seller-keystore-v1',
        filename: 'keystore-b.json',
        sha256: hex0x(sha256(otherKsBytes)),
        byteLength: otherKsBytes.byteLength,
        required: true,
        metaAddress: K.otherSeller.metaAddress,
      },
    ],
  });
  const conflictOpened = await decryptBackupInventory(conflictMetaInv, S_PASS);
  const conflictRes = verifyBackupInventory(conflictOpened, [
    { filename: 'keystore-a.json', bytes: ksBytes },
    { filename: 'keystore-b.json', bytes: otherKsBytes },
  ]);
  assert.equal(conflictRes.ok, false);
  assert.ok(conflictRes.reasons.some((r) => r.toLowerCase().includes('meta-address')));
});

test('M1: verifyBackupInventory enforces file count <= 1024, Uint8Array type, and per-file byteLength cap', async () => {
  const ksBytes = utf8ToBytes(K.files.valid.text);
  const invText = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [{
      id: '01-ks',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      sha256: hex0x(sha256(ksBytes)),
      byteLength: ksBytes.byteLength,
      required: true,
    }],
  });
  const opened = await decryptBackupInventory(invText, S_PASS);

  // > 1024 files refused
  const tooMany = Array.from({ length: 1025 }, (_, i) => ({
    filename: `f${i}.bin`,
    bytes: new Uint8Array(1),
  }));
  await refuses(() => verifyBackupInventory(opened, tooMany), 'tooLarge');

  // Non-Uint8Array bytes refused
  await refuses(() => verifyBackupInventory(opened, [{ filename: 'ghostpay-keystore.json', bytes: 'not-bytes' }]), 'invalidFile');

  // Per-file byteLength > 20 MiB refused
  const huge = new Uint8Array(LIMITS.tagArchiveBytes + 1);
  await refuses(() => verifyBackupInventory(opened, [{ filename: 'ghostpay-keystore.json', bytes: huge }]), 'tooLarge');
});

test('M2: parseAnnouncementJson enforces strict JSON/size/depth/proto-keys and rejects future ghostpay-stealth-public-v2+', async () => {
  const seller = await decryptSellerKeystore(K.files.valid.text, K_PASS);
  try {
    const a1 = byId('a1');
    const parsed = parseAnnouncementJson(JSON.stringify(a1.announcement));
    assert.equal(parsed.stealthAddress, a1.announcement.stealthAddress);

    // Reject duplicate keys, __proto__, constructor, prototype, depth > 8, oversized, non-ASCII
    await refuses(() => parseAnnouncementJson('{"a":1,"a":2}'), 'invalidAnnouncement');
    await refuses(() => parseAnnouncementJson('{"__proto__":{"polluted":true}}'), 'invalidAnnouncement');
    await refuses(() => parseAnnouncementJson('{"constructor":{}}'), 'invalidAnnouncement');
    await refuses(() => parseAnnouncementJson('{"prototype":{}}'), 'invalidAnnouncement');
    await refuses(() => parseAnnouncementJson('{"a":'.repeat(10) + '1' + '}'.repeat(10)), 'invalidAnnouncement');
    await refuses(() => parseAnnouncementJson(' '.repeat(16_385)), 'tooLarge');
    await refuses(() => parseAnnouncementJson('{"a":"é"}'), 'invalidAnnouncement');

    // Future ghostpay-stealth-public-v2 MUST throw unsupportedVersion (never fall through to raw announcement!)
    const futureV2 = {
      ...JSON.parse(S.files.public.text),
      format: 'ghostpay-stealth-public-v2',
    };
    await refuses(() => deriveStealthPaymentKey(seller, futureV2), 'unsupportedVersion');
    await refuses(() => deriveFromAnnouncement(seller, futureV2), 'unsupportedVersion');

    // Wrapping a public record must not turn it into an unvalidated raw announcement.
    const record = JSON.parse(S.files.public.text);
    await refuses(() => deriveStealthPaymentKey(seller, { announcement: { ...record, version: 2 } }), 'unsupportedVersion');
    await refuses(() => deriveStealthPaymentKey(seller, { announcement: { ...record, publicKey: null } }), 'invalidAnnouncement');
    const nested = deriveStealthPaymentKey(seller, { announcement: record });
    try {
      assert.equal(nested.stealthAddress, record.stealthAddress);
    } finally {
      nested.wipe();
    }

    // Any other format string MUST throw invalidAnnouncement (never fall through to raw announcement!)
    const bogusFormat = {
      ...a1.announcement,
      format: 'not-a-public-record-v1',
    };
    await refuses(() => deriveStealthPaymentKey(seller, bogusFormat), 'invalidAnnouncement');
  } finally {
    seller.wipe();
  }

  // Static check: app.ts must not use raw JSON.parse
  const appSrc = readFileSync(join(here, 'app.ts'), 'utf8');
  assert.doesNotMatch(appSrc, /\bJSON\.parse\s*\(/, 'app.ts must use parseAnnouncementJson instead of JSON.parse');
});

test('scalar operations use Noble instead of hand-written arithmetic or app-level string conversion', () => {
  const coreSrc = readFileSync(join(here, 'crypto-core.ts'), 'utf8');
  const inRangeMatch = coreSrc.match(/function inRange\([\s\S]*?\n\}/);
  assert.ok(inRangeMatch, 'inRange function not found');
  assert.match(inRangeMatch[0], /secp256k1\.utils\.isValidSecretKey/);
  assert.doesNotMatch(inRangeMatch[0], /BigInt|bytesToHex/);
  assert.match(coreSrc, /secp256k1\.Point\.Fn/);
  assert.doesNotMatch(coreSrc, /N_ORDER_BYTES|subtractOrderInPlace/);

  const deriveMatch = coreSrc.match(/export function deriveFromAnnouncement\([\s\S]*?\n\}/);
  assert.ok(deriveMatch, 'deriveFromAnnouncement function not found');
  assert.doesNotMatch(deriveMatch[0], /BigInt|toString\(16\)/, 'deriveFromAnnouncement must avoid BigInt/hex-string scalar conversions');
});

test('M4: Spec 19 tightened backup-inventory schema (ASCII-only plaintext, 280-char notes, 9 closed kinds, 64-char id, 128-char filename, depth<=8, proto keys)', async () => {
  const ksBytes = utf8ToBytes(K.files.valid.text);
  const baseEntry = {
    id: '01-keystore',
    kind: 'seller-keystore-v1',
    filename: 'ghostpay-keystore.json',
    sha256: hex0x(sha256(ksBytes)),
    byteLength: ksBytes.byteLength,
    required: true,
  };

  // Closed 9-kind set must match Spec 19
  assert.deepEqual([...BACKUP_INVENTORY_KINDS], [
    'seller-keystore-v1',
    'stealth-master-v1',
    'stealth-keypair-v1',
    'stealth-public-v1',
    'reconciliation-vault-v1',
    'tag-archive-v1',
    'payment-journal-v1',
    'sweep-journal-v1',
    'settings-exchange-v1',
  ]);

  // All 9 closed kinds accepted
  const all9 = BACKUP_INVENTORY_KINDS.map((kind, i) => ({
    ...baseEntry,
    id: `k${String(i).padStart(2, '0')}-${kind}`,
    kind,
  }));
  const all9Inv = await sealBackupInventory({ sessionProfile: 'standard', entries: all9, notes: 'a'.repeat(280) });
  const opened9 = await decryptBackupInventory(all9Inv, S_PASS);
  assert.equal(opened9.entries.length, 9);
  assert.equal(opened9.notes.length, 280);

  // Unknown kind refused
  const badKindInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [{ ...baseEntry, kind: 'custom-unknown-v1' }],
  });
  await refuses(() => decryptBackupInventory(badKindInv, S_PASS), 'invalidFile');

  // Non-ASCII notes refused (plaintext must be strictly printable ASCII 0x20..0x7e)
  const unicodeNotesInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [baseEntry],
    notes: 'Tor backup café',
  });
  await refuses(() => decryptBackupInventory(unicodeNotesInv, S_PASS), 'invalidFile');

  // Notes > 280 chars refused
  const longNotesInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [baseEntry],
    notes: 'x'.repeat(281),
  });
  await refuses(() => decryptBackupInventory(longNotesInv, S_PASS), 'invalidFile');

  // Control char in notes (\n escaped in JSON -> wait: raw control rejected; escaped \n is 0x5c 0x6e in JSON text -> notes value contains \n outside 0x20..0x7e -> refused!)
  const ctrlNotesInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [baseEntry],
    notes: 'line1\nline2',
  });
  await refuses(() => decryptBackupInventory(ctrlNotesInv, S_PASS), 'invalidFile');

  // Uppercase or >64 char id refused
  const upperIdInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [{ ...baseEntry, id: 'Keystore-01' }],
  });
  await refuses(() => decryptBackupInventory(upperIdInv, S_PASS), 'invalidFile');

  const longIdInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [{ ...baseEntry, id: 'a'.repeat(65) }],
  });
  await refuses(() => decryptBackupInventory(longIdInv, S_PASS), 'invalidFile');

  // Filename > 128 chars refused
  const longFileInv = await sealBackupInventory({
    sessionProfile: 'standard',
    entries: [{ ...baseEntry, filename: `${'a'.repeat(124)}.json` }],
  });
  await refuses(() => decryptBackupInventory(longFileInv, S_PASS), 'invalidFile');

  // __proto__ / constructor / prototype rejected in strict JSON parser (public record)
  await refuses(() => parsePublicRecord('{"__proto__":1}'), 'invalidFile');
  await refuses(() => parsePublicRecord('{"constructor":1}'), 'invalidFile');
  await refuses(() => parsePublicRecord('{"prototype":1}'), 'invalidFile');
  await refuses(() => parsePublicRecord('{"a":'.repeat(9) + '1' + '}'.repeat(9)), 'invalidFile');
});

test('I1: openSealed checks subtle() before running scryptAsync', () => {
  const coreSrc = readFileSync(join(here, 'crypto-core.ts'), 'utf8');
  const openSealedMatch = coreSrc.match(/async function openSealed\([\s\S]*?\n\}/);
  assert.ok(openSealedMatch, 'openSealed function not found');
  const subtlePos = openSealedMatch[0].indexOf('subtle()');
  const scryptPos = openSealedMatch[0].indexOf('scryptAsync(');
  assert.ok(subtlePos !== -1 && scryptPos !== -1 && subtlePos < scryptPos, 'subtle() must be checked before scryptAsync()');
});

// --- 10. Randomized parity: production vs standalone backup-inventory verifier ------------------------------------
//
// The standalone verifier decides whether it is safe to close a Tor session without the production code present, so
// it must never say ok where production says not ok (or throws). This seeded property test builds inventories with
// the production writers and compares both verdicts. It never needs scrypt: the opened header is built directly.
// Out of scope on purpose: expectedChainIds, hasUnresolvedPayments and hasUnresolvedSweeps are not modelled by the
// standalone verifier, and an upper-case expectedMetaAddress is only accepted by the standalone side (it normalizes).

const PARITY_SEED = 20261224;
const PARITY_SCENARIOS = 2400;
const PARITY_KINDS = [...BACKUP_INVENTORY_KINDS];
const PARITY_FILENAMES = [
  'ghostpay-keystore.json', 'ghostpay-stealth-master.json', 'ghostpay-stealth-keypair.json',
  'ghostpay-tags.gpa', 'ghostpay-wallet-attempts.txt', 'a.bin', 'b.bin',
];
const parityBytes = (name, tag) => utf8ToBytes(`${name}:${tag}`);

function buildParityScenarios(count) {
  let state = PARITY_SEED >>> 0;
  const rnd = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const metaA = K.seller.metaAddress;
  const metaB = K.otherSeller.metaAddress;
  const scenarios = [];
  let skipped = 0;
  for (let attempt = 0; scenarios.length < count && attempt < count * 4; attempt++) {
    const profile = pick(['standard', 'tor-ephemeral']);
    const specs = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => {
      const kind = pick(PARITY_KINDS);
      const filename = pick(PARITY_FILENAMES);
      const keyKind = kind === 'seller-keystore-v1' || kind === 'stealth-master-v1';
      const metaAddress = keyKind || rnd() < 0.2 ? pick([metaA, metaA, metaB]) : undefined;
      return { kind, filename, content: parityBytes(filename, `v${Math.floor(rnd() * 3)}`), required: rnd() < 0.6, metaAddress };
    });
    let doc;
    try {
      doc = production.createBackupInventory({
        sessionProfile: profile,
        createdAt: '2026-12-24T00:00:00Z',
        entries: specs.map((e, i) => production.buildInventoryEntry({
          id: `e${i}`, kind: e.kind, filename: e.filename, bytes: e.content, required: e.required,
          ...(e.metaAddress === undefined ? {} : { metaAddress: e.metaAddress }),
        })),
      });
    } catch {
      skipped++;
      continue;
    }
    const features = new Set();
    const files = [];
    doc.entries.forEach((entry, i) => {
      const roll = rnd();
      if (roll < 0.55) {
        files.push({ filename: entry.filename, bytes: specs[i].content });
      } else if (roll < 0.62) {
        features.add('tamper-hash');
        files.push({ filename: entry.filename, bytes: parityBytes(entry.filename, `t${Math.floor(rnd() * 2)}`) });
      } else if (roll < 0.7) {
        features.add('tamper-size');
        files.push({ filename: entry.filename, bytes: utf8ToBytes(`${entry.filename}:size${'x'.repeat(1 + Math.floor(rnd() * 3))}`) });
      } else if (roll < 0.8) {
        features.add('duplicate-copy');
        files.push({ filename: entry.filename, bytes: specs[i].content });
        files.push({ filename: entry.filename, bytes: parityBytes(entry.filename, 'copy') });
      } else {
        features.add('missing');
      }
    });
    if (rnd() < 0.3) {
      features.add('extra');
      const extraName = pick(['extra.txt', 'zzz.json']);
      files.push({ filename: extraName, bytes: parityBytes('x', 'y') });
      // An unlisted filename supplied twice yields no tampered entry, so only the duplicate rule can block it.
      const dupRoll = rnd();
      if (dupRoll < 0.2) {
        features.add('duplicate-extra');
        features.add('duplicate-extra-identical');
        files.push({ filename: extraName, bytes: parityBytes('x', 'y') });
      } else if (dupRoll < 0.4) {
        features.add('duplicate-extra');
        features.add('duplicate-extra-different');
        files.push({ filename: extraName, bytes: parityBytes('x', 'z') });
      }
    }
    if (new Set(doc.entries.map((entry) => entry.filename)).size < doc.entries.length) features.add('shared-filename');
    const options = {};
    if (rnd() < 0.3) options.requireKeyBackup = rnd() < 0.7;
    if (rnd() < 0.3) options.expectedMetaAddress = pick([metaA, metaB]);
    scenarios.push({ profile, doc, files, options, features });
  }
  return { scenarios, skipped };
}

// mutate relaxes ONE rule on one side so the sanity checks below can prove the comparison would notice.
function compareParity(scenario, mutate = {}) {
  const dedupe = (list) => {
    const seen = new Set();
    return list.filter((file) => {
      const key = `${file.filename}:${hashBackupBytes(file.bytes).sha256}`;
      return !seen.has(key) && seen.add(key);
    });
  };
  const prodDoc = mutate.productionProfile === undefined ? scenario.doc : { ...scenario.doc, sessionProfile: mutate.productionProfile };
  const prodFiles = mutate.productionDedupe === true ? dedupe(scenario.files) : scenario.files;
  let prod;
  let prodThrew = false;
  try {
    prod = production.verifyBackupInventoryFiles(prodDoc, prodFiles, scenario.options);
  } catch {
    prodThrew = true;
  }
  let sa;
  let saThrew = false;
  try {
    const opened = { header: { sessionProfile: mutate.standaloneProfile ?? scenario.profile }, entries: scenario.doc.entries };
    const digests = (mutate.standaloneDedupe === true ? dedupe(scenario.files) : scenario.files)
      .map((file) => ({ filename: file.filename, ...hashBackupBytes(file.bytes) }));
    sa = (mutate.standaloneVerify ?? verifyBackupInventoryDigests)(opened, digests, scenario.options);
  } catch {
    saThrew = true;
  }
  const problems = [];
  if (prodThrew) {
    // Production refuses duplicate or invalid input: the standalone side must never report a safe-to-close ok.
    if (!saThrew && sa.ok) problems.push('production threw but standalone ok');
    return { prodThrew, problems };
  }
  if (saThrew) {
    problems.push('standalone threw where production returned');
    return { prodThrew, problems };
  }
  if (sa.ok !== prod.ok) problems.push(`ok differs: production ${String(prod.ok)} standalone ${String(sa.ok)}`);
  if (prod.blockers.includes('missing-key-backup') !== (sa.keyBackupRequired && !sa.hasVerifiedKeyBackup)) {
    problems.push('key-backup requirement differs');
  }
  const prodMissingRequired = prod.missing.filter((entry) => entry.required).length;
  if (prodMissingRequired !== sa.missingRequired.length) problems.push('missing-required count differs');
  if (prod.tampered.length !== sa.tampered.length) problems.push('tampered count differs');
  const prodExtra = prod.extra.map((file) => file.filename).sort().join('\n');
  if (prodExtra !== [...sa.extraFiles].sort().join('\n')) problems.push('extra files differ');
  return { prodThrew, ok: prod.ok, problems };
}

function runParity(scenarios, mutate) {
  const divergences = [];
  let ok = 0;
  let notOk = 0;
  let threw = 0;
  for (const scenario of scenarios) {
    const outcome = compareParity(scenario, mutate);
    if (outcome.prodThrew) threw++;
    else if (outcome.ok) ok++;
    else notOk++;
    if (outcome.problems.length > 0) divergences.push({ profile: scenario.profile, options: scenario.options, problems: outcome.problems });
  }
  return { divergences, ok, notOk, threw };
}

let parityCache;
const parityScenarios = () => (parityCache ??= buildParityScenarios(PARITY_SCENARIOS));

test('parity: production and standalone backup-inventory verifiers agree on 2400 seeded scenarios', async (t) => {
  if ((await productionOrSkip(t)) === undefined) return;
  const parity = parityScenarios();
  assert.equal(parity.scenarios.length, PARITY_SCENARIOS, `only ${String(parity.scenarios.length)} scenarios built`);
  const stats = runParity(parity.scenarios);
  t.diagnostic(`parity scenarios=${String(parity.scenarios.length)} skipped=${String(parity.skipped)} ok=${String(stats.ok)} notOk=${String(stats.notOk)} productionRefused=${String(stats.threw)}`);
  assert.deepEqual(stats.divergences.slice(0, 3), [], `${String(stats.divergences.length)} divergences`);
  assert.equal(stats.divergences.length, 0);

  // The generator must actually exercise every dimension, or a green run proves little.
  const count = (predicate) => parity.scenarios.filter(predicate).length;
  assert.ok(count((s) => s.profile === 'tor-ephemeral') >= 600);
  assert.ok(count((s) => s.profile === 'standard') >= 600);
  for (const feature of ['tamper-hash', 'tamper-size', 'duplicate-copy', 'missing', 'extra', 'shared-filename', 'duplicate-extra']) {
    assert.ok(count((s) => s.features.has(feature)) >= 200, `feature ${feature} under-covered`);
  }
  for (const feature of ['duplicate-extra-identical', 'duplicate-extra-different']) {
    assert.ok(count((s) => s.features.has(feature)) >= 100, `feature ${feature} under-covered`);
  }
  for (const value of [true, false, undefined]) {
    assert.ok(count((s) => s.options.requireKeyBackup === value) >= 200, `requireKeyBackup=${String(value)} under-covered`);
  }
  assert.ok(count((s) => s.options.expectedMetaAddress === K.seller.metaAddress) >= 100);
  assert.ok(count((s) => s.options.expectedMetaAddress === K.otherSeller.metaAddress) >= 100);
  assert.ok(stats.ok >= 300, `only ${String(stats.ok)} ok verdicts`);
  assert.ok(stats.notOk >= 300, `only ${String(stats.notOk)} not-ok verdicts`);
  assert.ok(stats.threw >= 300, `only ${String(stats.threw)} production refusals`);
});

test('parity: relaxing the tor-ephemeral rule or the duplicate rule on either side is detected', async (t) => {
  if ((await productionOrSkip(t)) === undefined) return;
  const parity = parityScenarios();
  for (const mutate of [
    { standaloneProfile: 'standard' },
    { productionProfile: 'standard' },
    { standaloneDedupe: true },
    { productionDedupe: true },
  ]) {
    const { divergences } = runParity(parity.scenarios, mutate);
    assert.ok(divergences.length > 0, `mutation ${JSON.stringify(mutate)} went unnoticed`);
  }
});

// Real source mutations of the standalone verifier. The harness-input mutations above only prove the comparison can
// see a different input; these relax an actual rule in crypto-core.ts (one copy per mutation, loaded from a scratch
// directory, then deleted) and require the parity run to turn red. The anchor must still match exactly once, so a
// refactor of the verifier cannot silently turn this into a no-op.
const STANDALONE_RULE_MUTATIONS = [
  {
    rule: 'duplicate inputs block ok',
    from: '    && duplicateInputs.length === 0\n',
    to: '',
  },
  {
    rule: 'tor-ephemeral requires a verified key backup',
    from: "opened.header.sessionProfile === 'tor-ephemeral' || options.requireKeyBackup === true",
    to: 'options.requireKeyBackup === true',
  },
  {
    rule: 'a file provided more often than listed is a duplicate',
    from: 'if (providedCount > allowedCount) {',
    to: 'if (providedCount > allowedCount + 1000) {',
  },
  {
    rule: 'identical bytes supplied twice are a duplicate',
    from: 'if (seenFiles.has(identity)) duplicateNameSet.add(d.filename);',
    to: '',
  },
];

async function loadMutatedStandalone({ from, to }) {
  const source = readFileSync(join(here, 'crypto-core.ts'), 'utf8');
  assert.equal(source.split(from).length - 1, 1, `mutation anchor must match exactly once: ${JSON.stringify(from)}`);
  const dir = mkdtempSync(join(tmpdir(), 'gp-parity-mutation-'));
  try {
    // Node does not strip types inside node_modules, so the copy lives in a scratch dir that links to the repo's.
    symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir');
    const file = join(dir, 'crypto-core.ts');
    writeFileSync(file, source.replace(from, () => to));
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('parity: relaxing a rule inside the standalone verifier source turns the parity run red', async (t) => {
  if ((await productionOrSkip(t)) === undefined) return;
  const parity = parityScenarios();
  for (const mutation of STANDALONE_RULE_MUTATIONS) {
    const mutated = await loadMutatedStandalone(mutation);
    const { divergences } = runParity(parity.scenarios, { standaloneVerify: mutated.verifyBackupInventoryDigests });
    assert.ok(divergences.length > 0, `relaxing "${mutation.rule}" in crypto-core.ts went unnoticed by the parity run`);
  }
  // Control: an unmodified copy loaded the same way still agrees everywhere.
  const control = await loadMutatedStandalone({ from: STANDALONE_RULE_MUTATIONS[0].from, to: STANDALONE_RULE_MUTATIONS[0].from });
  assert.deepEqual(runParity(parity.scenarios, { standaloneVerify: control.verifyBackupInventoryDigests }).divergences, []);
});

test('parity: an unlisted file supplied twice is refused by production and blocks the standalone verdict', async (t) => {
  if ((await productionOrSkip(t)) === undefined) return;
  const content = utf8ToBytes('ghostpay-tags.gpa:v0');
  const doc = production.createBackupInventory({
    sessionProfile: 'standard',
    createdAt: '2026-12-24T00:00:00Z',
    entries: [production.buildInventoryEntry({ id: 'e0', kind: BACKUP_INVENTORY_KINDS[0], filename: 'a.bin', bytes: content, required: true })],
  });
  const opened = { header: { sessionProfile: 'standard' }, entries: doc.entries };
  for (const [label, second] of [['identical bytes', utf8ToBytes('x')], ['different bytes', utf8ToBytes('y')]]) {
    const files = [
      { filename: 'a.bin', bytes: content },
      { filename: 'x.txt', bytes: utf8ToBytes('x') },
      { filename: 'x.txt', bytes: second },
    ];
    assert.throws(() => production.verifyBackupInventoryFiles(doc, files, {}), (err) => String(err?.message ?? err).includes('error.stealthExport.duplicate'), `production, ${label}`);
    const digests = files.map((file) => ({ filename: file.filename, ...hashBackupBytes(file.bytes) }));
    const result = verifyBackupInventoryDigests(opened, digests, {});
    assert.equal(result.ok, false, `standalone, ${label}`);
    assert.deepEqual(result.duplicateInputs, ['x.txt']);
    assert.deepEqual(result.tampered, [], 'an unlisted duplicate produces no tampered entry, so only the duplicate rule can block it');
  }
});
