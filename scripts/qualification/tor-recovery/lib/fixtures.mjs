// Synthetic fixture generator. Every fixture is produced by the application's own export code path: the journal by
// `exportAttemptJournal` on real IndexedDB and Web Locks (the technique of tools/payment-journal-reader/test.mjs), the
// seller keystore and spec 18 files by the built @ghostpay/ux-vault codec. Nothing here is hand-assembled ciphertext,
// and every key, address, hash and passphrase is random per run (recorded as the seed) and has no value.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { build } from 'vite';
import { chromiumPath } from './browser.mjs';
import { repoRoot } from './sandbox.mjs';

export const SCRYPT_PRODUCTION_N = 2 ** 17;

/** Short random seed; `W3_SEED` pins it to reproduce a run. */
export function newSeed() {
  return process.env.W3_SEED ?? randomBytes(6).toString('hex');
}

/** Deterministic hex from a seed and a label, so a failing run can be rebuilt with the same synthetic values. */
export function seededHex(seed, label, bytes) {
  let out = '';
  for (let i = 0; out.length < bytes * 2; i++) out += createHash('sha256').update(`${seed}|${label}|${i}`).digest('hex');
  return out.slice(0, bytes * 2);
}

/** Builds the offline reader with its own build script and returns the artifact path, size and SHA-256. */
export function buildReader(destination) {
  execFileSync(process.execPath, [resolve(repoRoot, 'tools/payment-journal-reader/build.mjs'), destination], { stdio: 'pipe' });
  const bytes = readFileSync(destination);
  return { path: destination, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), html: bytes.toString('utf8') };
}

async function generatePassphrase() {
  const { createKeystoreApi } = await import('@ghostpay/ux-vault/portable');
  return createKeystoreApi().generatePassphrase();
}

/**
 * Journal exports from the real exporter in a throwaway Chromium page, in the order a user would make them:
 * empty -> after one unresolved attempt (`older`) -> after a submitted attempt with a replacement and a dismissed
 * payment (`newer`). `older` is a genuine authentic file that predates the live state.
 */
export async function makeJournalFixtures({ seed = newSeed(), passphrase } = {}) {
  const phrase = passphrase ?? (await generatePassphrase());
  const values = {
    account: `0x${seededHex(seed, 'account', 20)}`,
    unknownKey: `0x${seededHex(seed, 'unknownKey', 32)}`,
    submittedKey: `0x${seededHex(seed, 'submittedKey', 32)}`,
    dismissedKey: `0x${seededHex(seed, 'dismissedKey', 32)}`,
    originalHash: `0x${seededHex(seed, 'originalHash', 32)}`,
    replacementHash: `0x${seededHex(seed, 'replacementHash', 32)}`,
    chainId: 84532,
    nonce: 37,
  };
  const entry = resolve(repoRoot, 'apps/web/src/lib/duplicateAttemptJournal.ts');
  const bundle = await build({
    configFile: false, root: repoRoot, logLevel: 'error',
    resolve: { alias: {
      '@ghostpay/invoice-schema': resolve(repoRoot, 'packages/invoice-schema/src/index.ts'),
      '@ghostpay/ux-vault/portable': resolve(repoRoot, 'packages/ux-vault/src/portable.ts'),
    } },
    build: { write: false, lib: { entry, name: 'journal', formats: ['iife'] } },
  });
  const js = bundle[0].output.find((item) => item.type === 'chunk').code;
  const browser = await chromium.launch({ executablePath: chromiumPath() });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('http://localhost/export', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Synthetic GhostPay export</title>' }));
    const page = await context.newPage();
    await page.goto('http://localhost/export');
    await page.addScriptTag({ content: js });
    const files = await page.evaluate(async ({ v, pass }) => {
      const api = window.journal;
      const begin = (key) => api.withAttemptJournal((store) => api.beginAttempt({ kind: 'payment', account: v.account, chainId: v.chainId, key }, store));
      const empty = await api.exportAttemptJournal(pass);
      await begin(v.unknownKey);
      const older = await api.exportAttemptJournal(pass);
      const submitted = await begin(v.submittedKey);
      await api.withAttemptJournal((store) => api.finishAttempt(submitted, v.originalHash, store));
      await api.withAttemptJournal((store) => api.addReplacement(submitted.id, v.originalHash, v.nonce, v.replacementHash, store));
      const dismissed = await begin(v.dismissedKey);
      await api.clearAttemptLocked(dismissed.id, true);
      const newer = await api.exportAttemptJournal(pass);
      return { empty, older, newer };
    }, { v: values, pass: phrase });
    await context.close();
    return { seed, passphrase: phrase, values, files };
  } finally {
    await browser.close();
  }
}

const hex = (bytes) => Buffer.from(bytes).toString('hex');

/** A random seller written by the built keystore codec at the production scrypt cost (or `N`). */
export async function makeSellerKeystore({ seed = newSeed(), passphrase, N } = {}) {
  const { createKeystoreApi } = await import('@ghostpay/ux-vault/portable');
  const { secp256k1 } = await import('@noble/curves/secp256k1.js');
  const api = createKeystoreApi();
  const phrase = passphrase ?? api.generatePassphrase();
  const key = (label) => Uint8Array.from(Buffer.from(seededHex(seed, `seller-${label}`, 32), 'hex'));
  const keys = { spendingKey: key('spend'), viewingKey: key('view'), signingKey: key('sign') };
  const pub = (k) => hex(secp256k1.getPublicKey(k, true));
  const meta = { metaAddress: `st:eth:0x${pub(keys.spendingKey)}${pub(keys.viewingKey)}`, signer: pub(keys.signingKey) };
  const secrets = { spendingKey: hex(keys.spendingKey), viewingKey: hex(keys.viewingKey), signingKey: hex(keys.signingKey) };
  const text = await api.encryptKeystore({ spendingKey: Uint8Array.from(keys.spendingKey), viewingKey: Uint8Array.from(keys.viewingKey), signingKey: Uint8Array.from(keys.signingKey) }, meta, phrase, N === undefined ? {} : { N });
  return { seed, passphrase: phrase, text, meta, secrets };
}

/**
 * The published vector seller (test-vectors/seller-keystore-v1.json, whose keys also own the spec 18 vector payments)
 * written by the built keystore codec at the production scrypt cost, so a restored keystore can recover real vector funds.
 */
export async function makeVectorSellerKeystore({ passphrase } = {}) {
  const { createKeystoreApi } = await import('@ghostpay/ux-vault/portable');
  const api = createKeystoreApi();
  const vectors = JSON.parse(readFileSync(join(repoRoot, 'test-vectors/seller-keystore-v1.json'), 'utf8'));
  const phrase = passphrase ?? api.generatePassphrase();
  const bytes = (h) => Uint8Array.from(Buffer.from(h.slice(2), 'hex'));
  const meta = { metaAddress: vectors.seller.metaAddress, signer: vectors.seller.signer };
  const text = await api.encryptKeystore({ spendingKey: bytes(vectors.seller.spendingPrivateKey), viewingKey: bytes(vectors.seller.viewingPrivateKey), signingKey: bytes(vectors.seller.signingPrivateKey) }, meta, phrase);
  return { passphrase: phrase, text, meta, secrets: { spendingKey: vectors.seller.spendingPrivateKey, viewingKey: vectors.seller.viewingPrivateKey, signingKey: vectors.seller.signingPrivateKey } };
}

/**
 * Spec 18 files for the repository's published vector seller, written by the built codec. `selected` omits the last
 * announcement on purpose, which models an export that is incomplete relative to the chain.
 */
export async function makeSpec18Fixtures({ passphrase } = {}) {
  const vectors = JSON.parse(readFileSync(join(repoRoot, 'test-vectors/stealth-export.json'), 'utf8'));
  const portable = await import('@ghostpay/ux-vault/portable');
  const api = portable.createStealthExportApi();
  const phrase = passphrase ?? portable.createKeystoreApi().generatePassphrase();
  const keys = () => ({
    spendingSecret: Uint8Array.from(Buffer.from(vectors.seller.spendingPrivateKey.slice(2), 'hex')),
    viewingSecret: Uint8Array.from(Buffer.from(vectors.seller.viewingPrivateKey.slice(2), 'hex')),
  });
  const exportedAt = new Date('2026-11-18T12:34:56.789Z');
  const items = vectors.announcements.map((a) => api.buildVerifiedPayment({
    chainId: vectors.chainId,
    announcement: { ...a.announcement, schemeId: BigInt(a.announcement.schemeId), blockNumber: BigInt(a.announcement.blockNumber) },
    keys: keys(),
    exportedAt,
  }));
  const selected = items.slice(0, -1);
  const files = {
    publicRecord: api.serializePublicRecord(items[0].record),
    single: await api.encryptPaymentKeys([items[0]], { scope: 'single', passphrase: phrase }),
    selected: await api.encryptPaymentKeys(selected, { scope: 'selected', passphrase: phrase }),
    allDiscovered: await api.encryptPaymentKeys(items, { scope: 'all-discovered', passphrase: phrase }),
    // Same label, fewer payments: shows that `all-discovered` is the exporter's statement, not an authenticated inventory.
    understated: await api.encryptPaymentKeys([items[0]], { scope: 'all-discovered', passphrase: phrase }),
    master: await api.encryptMasterBackup(keys(), { passphrase: phrase, exportedAt }),
    rawPrivateKey: vectors.files.rawPrivateKey.text,
  };
  const expected = vectors.announcements.map((a) => ({ id: a.id, announcement: a.announcement, stealthAddress: a.expected.stealthAddress, privateKey: a.expected.privateKey }));
  for (const item of items) item.secret.fill(0);
  return { passphrase: phrase, chainId: vectors.chainId, files, expected, omittedFromSelected: expected[expected.length - 1], sellerMetaAddress: vectors.seller.metaAddress, sellerKeys: { spending: vectors.seller.spendingPrivateKey, viewing: vectors.seller.viewingPrivateKey } };
}
