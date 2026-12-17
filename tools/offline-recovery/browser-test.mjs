#!/usr/bin/env node
// Real-browser offline QA for the standalone GhostPay Offline Recovery Utility.
// Builds the single-file HTML into a temporary directory, opens it via file:// in headless
// Google Chrome (offline) at both desktop (1280x844) and mobile (390x844) viewports,
// enforces zero network requests, zero storage writes, zero console/page errors,
// and verifies all 6 end-to-end recovery & security workflows.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { chromium } from 'playwright';

import { buildOfflineRecoveryHtml } from './build.mjs';
import { BACKUP_INVENTORY_DOMAIN, BACKUP_INVENTORY_FORMAT, canonical } from './crypto-core.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const CHROME_PATH = '/usr/bin/google-chrome';

const K = JSON.parse(readFileSync(resolve(repoRoot, 'test-vectors/seller-keystore-v1.json'), 'utf8'));
const S = JSON.parse(readFileSync(resolve(repoRoot, 'test-vectors/stealth-export.json'), 'utf8'));
const T = JSON.parse(readFileSync(resolve(repoRoot, 'test-vectors/tags.json'), 'utf8'));

const ALL_SECRET_HEX = [
  K.seller.spendingPrivateKey,
  K.seller.viewingPrivateKey,
  K.seller.signingPrivateKey,
  K.otherSeller.spendingPrivateKey,
  K.otherSeller.viewingPrivateKey,
  K.otherSeller.signingPrivateKey,
  ...S.announcements.map((a) => a.expected.privateKey),
].map((k) => k.slice(2).toLowerCase());

function hex0x(b) {
  return `0x${bytesToHex(b)}`;
}

async function sealTestTagArchive(passphrase, records) {
  const N = 16384;
  const r = 8;
  const p = 1;
  const salt = new Uint8Array(16).fill(0x2a);
  const iv = new Uint8Array(12).fill(0x3b);
  const header = new Uint8Array(24);
  header.set(utf8ToBytes('GPA1'), 0);
  header[4] = 1;
  header[5] = 14;
  header[6] = r;
  header[7] = p;
  header.set(salt, 8);

  const passBytes = utf8ToBytes(passphrase.normalize('NFKC'));
  const rawKey = await scryptAsync(passBytes, salt, { N, r, p, dkLen: 32, maxmem: 2 ** 29 });
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const body = utf8ToBytes(JSON.stringify({
    version: 1,
    createdAt: 1700000999000,
    keyVersion: 1,
    records,
    history: { '11155111': 'opaque-encrypted-history' },
  }));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header, tagLength: 128 }, key, body),
  );
  const out = new Uint8Array(24 + 12 + ct.byteLength);
  out.set(header, 0);
  out.set(iv, 24);
  out.set(ct, 36);
  passBytes.fill(0);
  rawKey.fill(0);
  body.fill(0);
  return out;
}

async function sealTestInventory(passphrase, entries, notes) {
  const N = 16384;
  const r = 8;
  const p = 1;
  const saltHex = '0x4142434445464748494a4b4c4d4e4f50';
  const ivHex = '0x5152535455565758595a5b5c';
  const header = {
    format: BACKUP_INVENTORY_FORMAT,
    version: 1,
    sessionProfile: 'tor-ephemeral',
    createdAt: '2026-12-17T06:00:00Z',
    count: entries.length,
    kdf: { name: 'scrypt', N, r, p, dkLen: 32, salt: saltHex },
    cipher: { name: 'AES-256-GCM', iv: ivHex, tagLength: 128 },
  };
  const bodyText = canonical(notes === undefined ? { entries } : { entries, notes });
  const aad = utf8ToBytes(`${BACKUP_INVENTORY_DOMAIN}\n${canonical(header)}`);
  const passBytes = utf8ToBytes(passphrase.normalize('NFKC'));
  const rawKey = await scryptAsync(passBytes, hexToBytes(saltHex.slice(2)), { N, r, p, dkLen: 32, maxmem: 2 ** 29 });
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: hexToBytes(ivHex.slice(2)), additionalData: aad, tagLength: 128 },
      key,
      utf8ToBytes(bodyText),
    ),
  );
  passBytes.fill(0);
  rawKey.fill(0);
  return JSON.stringify({ ...header, ciphertext: hex0x(ct) }, null, 2);
}

async function runViewportSuite(browser, htmlUrl, fixtures, viewport) {
  const label = `${viewport.width}x${viewport.height}`;
  const context = await browser.newContext({ viewport, offline: true });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const forbiddenRequests = [];

  await page.addInitScript(() => {
    window.__storageWrites = [];
    const origSetItem = Storage.prototype.setItem;
    const origRemoveItem = Storage.prototype.removeItem;
    const origClear = Storage.prototype.clear;
    Storage.prototype.setItem = function (k, v) {
      window.__storageWrites.push(`Storage.setItem(${String(k)})`);
      return origSetItem.call(this, k, v);
    };
    Storage.prototype.removeItem = function (k) {
      window.__storageWrites.push(`Storage.removeItem(${String(k)})`);
      return origRemoveItem.call(this, k);
    };
    Storage.prototype.clear = function () {
      window.__storageWrites.push('Storage.clear()');
      return origClear.call(this);
    };
    if (window.indexedDB) {
      const origOpen = window.indexedDB.open.bind(window.indexedDB);
      const origDel = window.indexedDB.deleteDatabase.bind(window.indexedDB);
      window.indexedDB.open = function (...args) {
        window.__storageWrites.push(`indexedDB.open(${String(args[0])})`);
        return origOpen(...args);
      };
      window.indexedDB.deleteDatabase = function (...args) {
        window.__storageWrites.push(`indexedDB.deleteDatabase(${String(args[0])})`);
        return origDel(...args);
      };
    }
    const cookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (cookieDesc && cookieDesc.set) {
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get() {
          return cookieDesc.get ? cookieDesc.get.call(this) : '';
        },
        set(val) {
          window.__storageWrites.push('document.cookie=');
          cookieDesc.set.call(this, val);
        },
      });
    }
  });

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (!url.startsWith('file://')) {
      forbiddenRequests.push(url);
      await route.abort();
      return;
    }
    await route.continue();
  });

  page.on('request', (req) => {
    const url = req.url();
    if (!url.startsWith('file://')) {
      forbiddenRequests.push(url);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });

  await page.goto(htmlUrl, { waitUntil: 'load' });

  // Verify responsive layout (no horizontal overflow)
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `[${label}] horizontal overflow: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
  );

  // --- Scenario 1: Unlock Seller Keystore v1 -> verify masked keys & no signing key -> derive payment key offline ---
  await page.setInputFiles('#recovery-file', fixtures.keystorePath);
  await page.waitForSelector('#detected-box:not([hidden])');
  const detectedText = await page.textContent('#detected-details');
  assert.ok(detectedText.includes('Encrypted Seller Keystore (v1)'), `[${label}] keystore not detected`);
  assert.ok(detectedText.includes(K.seller.metaAddress), `[${label}] metaAddress preview missing`);

  await page.fill('#recovery-passphrase', K.passphrase);
  await page.click('#recovery-submit');
  await page.waitForSelector('[data-reveal-key="spending-key"]');

  // Keys MUST be masked before Reveal is clicked, and invoice-signing key MUST never appear
  const beforeRevealText = (await page.textContent('#recovery-output')).toLowerCase();
  assert.ok(beforeRevealText.includes(K.seller.metaAddress.toLowerCase()), `[${label}] metaAddress missing`);
  assert.equal(beforeRevealText.includes(K.seller.spendingPrivateKey.slice(2)), false, `[${label}] spending key leaked before Reveal`);
  assert.equal(beforeRevealText.includes(K.seller.viewingPrivateKey.slice(2)), false, `[${label}] viewing key leaked before Reveal`);
  assert.equal(beforeRevealText.includes(K.seller.signingPrivateKey.slice(2)), false, `[${label}] signing key leaked`);
  assert.equal(await page.locator('[data-reveal-key="signing-key"]').count(), 0, `[${label}] signing key reveal button must not exist`);

  // Reveal spending & viewing keys explicitly
  await page.click('[data-reveal-key="spending-key"]');
  assert.equal(await page.textContent('[data-secret-display="spending-key"]'), K.seller.spendingPrivateKey);
  await page.click('[data-reveal-key="viewing-key"]');
  assert.equal(await page.textContent('[data-secret-display="viewing-key"]'), K.seller.viewingPrivateKey);

  // Status bar (aria-live) must NEVER contain any secret
  const statusAfterKs = (await page.textContent('#status')).toLowerCase();
  for (const sec of ALL_SECRET_HEX) {
    assert.equal(statusAfterKs.includes(sec), false, `[${label}] secret leaked into #status`);
  }

  // Derive one-time payment key offline in Step 2 using vector announcement a3 (omitted from archive)
  const a3 = S.announcements.find((a) => a.id === 'a3');
  await page.click('#tab-derive');
  await page.waitForSelector('#panel-derive:not([hidden])');
  const masterBanner = await page.textContent('#derive-master-status');
  assert.ok(masterBanner.includes(K.seller.metaAddress), `[${label}] Step 2 should show unlocked metaAddress`);

  await page.fill('#derive-json', JSON.stringify(a3.announcement, null, 2));
  await page.click('#derive-submit');
  await page.waitForSelector('[data-reveal-key="derived-payment-key"]');

  const deriveTextBefore = (await page.textContent('#derive-output')).toLowerCase();
  assert.ok(deriveTextBefore.includes(a3.expected.stealthAddress.toLowerCase()), `[${label}] derived stealthAddress missing`);
  assert.equal(deriveTextBefore.includes(a3.expected.privateKey.slice(2)), false, `[${label}] derived key leaked before Reveal`);
  assert.equal(await page.locator('#derive-output [data-payer-refund-warning="true"]').count(), 1, `[${label}] payer warning missing in Step 2`);

  await page.click('[data-reveal-key="derived-payment-key"]');
  assert.equal(await page.textContent('[data-secret-display="derived-payment-key"]'), a3.expected.privateKey);

  // --- Scenario 2: Unlock Spec 18 Stealth Keypair v1 archive -> verify count, addresses, reveal, payer warning ---
  await page.click('#tab-recover');
  await page.setInputFiles('#recovery-file', fixtures.keypairArchivePath);
  await page.waitForSelector('#detected-box:not([hidden])');
  assert.ok((await page.textContent('#detected-details')).includes('Encrypted Stealth Payment Keys (v1)'));

  await page.fill('#recovery-passphrase', S.passphrase);
  await page.click('#recovery-submit');
  await page.waitForSelector('[data-reveal-key="payment-key-0"]');

  const kpText = await page.textContent('#recovery-output');
  assert.ok(kpText.includes('Verified 3 One-Time Payment Key(s)'), `[${label}] expected 3 payments`);
  assert.equal(await page.locator('#recovery-output [data-payer-refund-warning="true"]').count(), 1, `[${label}] payer refund warning missing`);
  const warningText = (await page.textContent('#recovery-output [data-payer-refund-warning="true"]')).toLowerCase();
  assert.ok(warningText.includes('original payer') && warningText.includes('refund'), `[${label}] warning text incomplete`);

  // Verify payment 0 (a4, sorted lowest stealthAddress 0x1e17...) is hidden until Reveal and matches vector
  const a4 = S.announcements.find((a) => a.id === 'a4');
  assert.ok(kpText.includes(a4.expected.stealthAddress));
  assert.equal(kpText.toLowerCase().includes(a4.expected.privateKey.slice(2)), false, `[${label}] payment key leaked before Reveal`);
  await page.click('[data-reveal-key="payment-key-0"]');
  assert.equal(await page.textContent('[data-secret-display="payment-key-0"]'), a4.expected.privateKey);

  // --- Scenario 3: Unlock .gpa Tag Archive (official unicode + adversarial XSS/RTL test) ---
  await page.setInputFiles('#recovery-file', fixtures.tagsOfficialPath);
  await page.waitForSelector('#detected-box:not([hidden])');
  await page.fill('#recovery-passphrase', T.valid[2].passphrase);
  await page.click('#recovery-submit');
  await page.waitForSelector('[data-tag-record="0"]');
  const officialTagText = await page.textContent('#recovery-output');
  assert.ok(officialTagText.includes('Rechnung Nr. 7 – München'));
  assert.ok(officialTagText.includes('日本語のメモ'));
  assert.ok(officialTagText.includes('84532'));

  // Adversarial RTL + HTML/script tag archive: must render as literal text in <bdi dir="auto"> with ZERO XSS
  await page.setInputFiles('#recovery-file', fixtures.tagsXssPath);
  await page.waitForSelector('#detected-box:not([hidden])');
  await page.fill('#recovery-passphrase', S.passphrase);
  await page.click('#recovery-submit');
  await page.waitForSelector('[data-tag-record="0"]');
  const xssFlag = await page.evaluate(() => window.__xssTriggered === true);
  assert.equal(xssFlag, false, `[${label}] XSS executed from tag archive!`);
  assert.equal(await page.locator('#recovery-output img, #recovery-output script').count(), 0, `[${label}] HTML injected into #recovery-output!`);
  const bdiTexts = await page.locator('#recovery-output bdi[dir="auto"]').allTextContents();
  assert.ok(
    bdiTexts.some((t) => t.includes('<img src=x onerror="window.__xssTriggered=true">') && t.includes('مرحبا')),
    `[${label}] adversarial RTL/HTML text not safely rendered in <bdi dir="auto">`,
  );

  // --- Scenario 4: Unlock Backup Inventory v1 -> complete set passes, tampered & missing fail closed ---
  await page.click('#tab-inventory');
  await page.waitForSelector('#panel-inventory:not([hidden])');
  await page.setInputFiles('#inventory-file', fixtures.inventoryPath);
  await page.fill('#inventory-passphrase', S.passphrase);
  await page.click('#inventory-unlock');
  await page.waitForSelector('#inventory-verify-section:not([hidden])');

  // Complete set -> PASS
  await page.setInputFiles('#inventory-backup-files', [
    fixtures.invKeystorePath,
    fixtures.invKeypairPath,
    fixtures.invTagsPath,
  ]);
  await page.click('#inventory-verify-btn');
  await page.waitForSelector('#inventory-output .banner-ok');
  assert.ok((await page.textContent('#inventory-output')).includes('PASS — Backup set verified'));
  assert.equal(await page.locator('[data-inventory-status="verified"]').count(), 3);

  // Tampered keystore -> FAIL
  await page.setInputFiles('#inventory-backup-files', [
    fixtures.invTamperedKeystorePath,
    fixtures.invKeypairPath,
    fixtures.invTagsPath,
  ]);
  await page.click('#inventory-verify-btn');
  await page.waitForSelector('#inventory-output .banner-err');
  assert.ok((await page.textContent('#inventory-output')).includes('FAIL — Backup set incomplete or modified'));
  assert.equal(await page.locator('[data-inventory-status="hash-mismatch"]').count(), 1);

  // Missing required file -> FAIL
  await page.setInputFiles('#inventory-backup-files', [fixtures.invKeystorePath]);
  await page.click('#inventory-verify-btn');
  await page.waitForSelector('#inventory-output .banner-err');
  assert.equal(await page.locator('[data-inventory-status="missing"]').count(), 2);

  // --- Scenario 5: Wrong passphrase & tampered ciphertext fail closed with zero secret leakage ---
  await page.click('#tab-recover');
  await page.setInputFiles('#recovery-file', fixtures.keystorePath);
  await page.fill('#recovery-passphrase', `${K.passphrase}-wrong`);
  await page.click('#recovery-submit');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('wrongPassphraseOrModified'));
  assert.equal(await page.locator('#recovery-output').evaluate((n) => n.childNodes.length), 0);
  const wrongStatus = (await page.textContent('#status')).toLowerCase();
  for (const sec of ALL_SECRET_HEX) {
    assert.equal(wrongStatus.includes(sec), false, `[${label}] secret leaked on wrong passphrase`);
  }

  await page.setInputFiles('#recovery-file', fixtures.tamperedKeypairPath);
  await page.fill('#recovery-passphrase', S.passphrase);
  await page.click('#recovery-submit');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('wrongPassphraseOrModified'));
  assert.equal(await page.locator('#recovery-output').evaluate((n) => n.childNodes.length), 0);

  // --- Scenario 6: Clear & wipe screen removes all secret DOM nodes and clears inputs ---
  await page.setInputFiles('#recovery-file', fixtures.keystorePath);
  await page.fill('#recovery-passphrase', K.passphrase);
  await page.click('#recovery-submit');
  await page.waitForSelector('[data-reveal-key="spending-key"]');
  await page.click('[data-reveal-key="spending-key"]');
  assert.equal(await page.textContent('[data-secret-display="spending-key"]'), K.seller.spendingPrivateKey);

  // Verify L1: passphrase input is cleared & reset to password after successful unlock
  assert.equal(await page.inputValue('#recovery-passphrase'), '', `[${label}] passphrase must be cleared after unlock`);
  assert.equal(await page.getAttribute('#recovery-passphrase', 'type'), 'password');

  await page.click('#wipe-btn');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('Cleared and wiped'));

  assert.equal(await page.locator('#recovery-output').evaluate((n) => n.childNodes.length), 0);
  assert.equal(await page.locator('#derive-output').evaluate((n) => n.childNodes.length), 0);
  assert.equal(await page.locator('#inventory-output').evaluate((n) => n.childNodes.length), 0);
  assert.equal(await page.locator('[data-secret-display]').count(), 0);
  assert.equal(await page.inputValue('#recovery-passphrase'), '');
  assert.equal(await page.inputValue('#derive-json'), '');
  assert.equal(await page.inputValue('#inventory-passphrase'), '');
  assert.equal(await page.isDisabled('#derive-submit'), true);

  const bodyAfterWipe = (await page.textContent('body')).toLowerCase();
  for (const sec of ALL_SECRET_HEX) {
    assert.equal(bodyAfterWipe.includes(sec), false, `[${label}] secret remained in DOM after Clear & wipe`);
  }

  // --- Scenario 7 (H1): Clear & wipe screen during an in-flight unlock must NEVER resurrect secrets ---
  await page.click('#tab-recover');
  await page.setInputFiles('#recovery-file', fixtures.keystorePath);
  await page.waitForSelector('#detected-box:not([hidden])');
  // L1 check: sellerKeystore shows expected-meta-field and hides expected-chain-field
  await page.click('#recovery-options > summary');
  assert.equal(await page.locator('#expected-meta-field').isHidden(), false, `[${label}] expected-meta-field should be visible for keystore`);
  assert.equal(await page.locator('#expected-chain-field').isHidden(), true, `[${label}] expected-chain-field should be hidden for keystore`);

  // Deterministically hold the next crypto.subtle.decrypt call in-flight so Clear & wipe runs mid-unlock!
  await page.evaluate(() => {
    window.__decryptInFlight = false;
    window.__decryptResolved = false;
    const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    window.__restoreDecrypt = () => {
      crypto.subtle.decrypt = origDecrypt;
    };
    crypto.subtle.decrypt = async function (...args) {
      window.__decryptInFlight = true;
      await new Promise((resolve) => {
        window.__releaseDecrypt = resolve;
      });
      const out = await origDecrypt(...args);
      window.__decryptResolved = true;
      return out;
    };
  });

  await page.fill('#recovery-passphrase', K.passphrase);
  await page.click('#recovery-submit');
  await page.waitForFunction(() => window.__decryptInFlight === true);
  // Trigger Clear & wipe while decryptSellerKeystore is actively awaiting crypto.subtle.decrypt!
  await page.click('#wipe-btn');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('Cleared and wiped'));

  // Now release the real WebCrypto decryption promise and wait for it to resolve after wipe
  await page.evaluate(() => {
    window.__releaseDecrypt();
    window.__restoreDecrypt();
  });
  await page.waitForFunction(() => window.__decryptResolved === true);
  await page.waitForTimeout(150);

  assert.equal(await page.locator('#recovery-output').evaluate((n) => n.childNodes.length), 0, `[${label}] H1: stale unlock resurrected DOM output!`);
  assert.equal(await page.locator('[data-secret-display]').count(), 0, `[${label}] H1: stale unlock resurrected secret display!`);
  assert.equal(await page.isDisabled('#recovery-submit'), true, `[${label}] H1: stale unlock re-enabled submit button!`);
  assert.ok((await page.textContent('#status')).includes('Cleared and wiped'), `[${label}] H1: stale unlock overwrote #status!`);
  await page.click('#tab-derive');
  assert.ok((await page.textContent('#derive-master-status')).includes('No master keys unlocked yet'), `[${label}] H1: stale unlock resurrected master session!`);
  assert.equal(await page.isDisabled('#derive-submit'), true);
  const bodyAfterRace = (await page.textContent('body')).toLowerCase();
  for (const sec of ALL_SECRET_HEX) {
    assert.equal(bodyAfterRace.includes(sec), false, `[${label}] H1: secret leaked into DOM after stale unlock resolved`);
  }

  // --- Scenario 8 (M1 & M2): 250-tag pagination + Step 2 oversized file cap + strict JSON / v2 rejection ---
  await page.click('#tab-recover');
  await page.setInputFiles('#recovery-file', fixtures.tagsPaginatedPath);
  await page.waitForSelector('#detected-box:not([hidden])');
  await page.fill('#recovery-passphrase', S.passphrase);
  await page.click('#recovery-submit');
  await page.waitForSelector('[data-tag-record="0"]');
  assert.equal(await page.locator('[data-tag-record]').count(), 200, `[${label}] M1: initial page must render 200 tags`);
  assert.equal(await page.locator('[data-tag-load-more="true"]').count(), 1, `[${label}] M1: Show more button missing`);
  await page.click('[data-tag-load-more="true"]');
  assert.equal(await page.locator('[data-tag-record]').count(), 250, `[${label}] M1: Show more should reveal remaining 50 tags`);
  assert.equal(await page.locator('[data-tag-load-more="true"]').count(), 0, `[${label}] M1: Show more should hide when all loaded`);

  // Unlock keystore to test Step 2 strict JSON, v2 rejection, and >16 KiB pre-read rejection
  await page.setInputFiles('#recovery-file', fixtures.keystorePath);
  await page.waitForSelector('#detected-box:not([hidden])');
  await page.fill('#recovery-passphrase', K.passphrase);
  await page.click('#recovery-submit');
  await page.waitForSelector('[data-reveal-key="spending-key"]');

  await page.click('#tab-derive');
  await page.setInputFiles('#derive-file', fixtures.oversizedAnnouncementPath);
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('tooLarge'));
  await page.fill('#derive-json', '{"a":1,"a":2}');
  await page.click('#derive-submit');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('invalidAnnouncement'));

  const v2Public = { ...JSON.parse(S.files.public.text), format: 'ghostpay-stealth-public-v2' };
  await page.fill('#derive-json', JSON.stringify(v2Public));
  await page.click('#derive-submit');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('unsupportedVersion'));

  // --- Scenario 9 (H2): Duplicate unlisted filename in Step 3 fails closed and renders in <bdi dir="auto"> ---
  await page.click('#tab-inventory');
  await page.setInputFiles('#inventory-file', fixtures.inventoryPath);
  await page.fill('#inventory-passphrase', S.passphrase);
  await page.click('#inventory-unlock');
  await page.waitForSelector('#inventory-verify-section:not([hidden])');
  assert.equal(await page.inputValue('#inventory-passphrase'), '', `[${label}] L1: inventory passphrase must clear after unlock`);
  await page.setInputFiles('#inventory-backup-files', [
    fixtures.invKeystorePath,
    fixtures.invKeypairPath,
    fixtures.invTagsPath,
    fixtures.invDupExtra1Path,
    fixtures.invDupExtra2Path,
  ]);
  await page.click('#inventory-verify-btn');
  await page.waitForSelector('#inventory-output .banner-err');
  assert.equal(await page.locator('[data-duplicate-inputs-banner="true"]').count(), 1, `[${label}] H2: duplicate inputs banner missing`);
  const dupBdi = await page.locator('[data-duplicate-inputs-banner="true"] bdi[dir="auto"]').allTextContents();
  assert.ok(dupBdi.includes('extra-dup.json'), `[${label}] H2: duplicate filename not rendered inside <bdi dir="auto">`);

  // Clean wipe before finishing viewport check
  await page.click('#wipe-btn');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('Cleared and wiped'));

  // Final runtime invariant assertions
  const storageWrites = await page.evaluate(() => window.__storageWrites);
  assert.deepEqual(storageWrites, [], `[${label}] unexpected storage writes: ${JSON.stringify(storageWrites)}`);
  assert.deepEqual(forbiddenRequests, [], `[${label}] unexpected network requests: ${JSON.stringify(forbiddenRequests)}`);
  assert.deepEqual(consoleErrors, [], `[${label}] unexpected console errors: ${JSON.stringify(consoleErrors)}`);
  assert.deepEqual(pageErrors, [], `[${label}] unexpected page errors: ${JSON.stringify(pageErrors)}`);

  await context.close();
  return { label, overflow, storageWrites: 0, forbiddenRequests: 0, consoleErrors: 0, pageErrors: 0 };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'gp-offline-recovery-qa-'));
  let browser;
  try {
    const { html, sha256Hex } = await buildOfflineRecoveryHtml();
    const htmlPath = join(dir, 'ghostpay-offline-recovery.html');
    writeFileSync(htmlPath, html, { encoding: 'utf8', flag: 'wx' });
    const htmlUrl = pathToFileURL(htmlPath).href;

    // Prepare fixture files in temp dir
    const keystorePath = join(dir, 'seller-keystore.json');
    writeFileSync(keystorePath, K.files.valid.text, 'utf8');

    const keypairArchivePath = join(dir, 'stealth-keypairs.json');
    writeFileSync(keypairArchivePath, S.files.archive.text, 'utf8');

    const tamperedKeypairObj = JSON.parse(S.files.single.text);
    const ct = tamperedKeypairObj.ciphertext;
    tamperedKeypairObj.ciphertext = `${ct.slice(0, 10)}${ct[10] === '0' ? '1' : '0'}${ct.slice(11)}`;
    const tamperedKeypairPath = join(dir, 'tampered-keypair.json');
    writeFileSync(tamperedKeypairPath, JSON.stringify(tamperedKeypairObj, null, 2), 'utf8');

    const tagsOfficialPath = join(dir, 'official-tags.gpa');
    writeFileSync(tagsOfficialPath, hexToBytes(T.valid[2].archiveHex));

    const xssArchiveBytes = await sealTestTagArchive(S.passphrase, [
      {
        chainId: 11155111,
        createdAt: 1700000000001,
        updatedAt: 1700000000002,
        payload: {
          stealthAddress: '0x00000000000000000000000000000000000000aa',
          announcementId: `0x${'ab'.repeat(32)}:0`,
          logIndex: 0,
          clientLabel: 'مرحبا <img src=x onerror="window.__xssTriggered=true">',
          invoiceLabel: '<script>window.__xssTriggered=true</script>',
          notes: '\u202Ertl-test <b>bold</b>',
        },
      },
    ]);
    const tagsXssPath = join(dir, 'adversarial-tags.gpa');
    writeFileSync(tagsXssPath, xssArchiveBytes);

    // Prepare backup-inventory-v1 fixture set with exact filenames in a subfolder
    const invDir = mkdtempSync(join(dir, 'inv-set-'));
    const invKeystorePath = join(invDir, 'ghostpay-keystore.json');
    const invKeypairPath = join(invDir, 'ghostpay-stealth-keypair.json');
    const invTagsPath = join(invDir, 'ghostpay-tags.gpa');
    const ksBytes = utf8ToBytes(K.files.valid.text);
    const kpBytes = utf8ToBytes(S.files.single.text);
    const tagBytes = hexToBytes(T.valid[0].archiveHex);
    writeFileSync(invKeystorePath, ksBytes);
    writeFileSync(invKeypairPath, kpBytes);
    writeFileSync(invTagsPath, tagBytes);

    const tamperDir = mkdtempSync(join(dir, 'inv-tamper-'));
    const invTamperedKeystorePath = join(tamperDir, 'ghostpay-keystore.json');
    const badKs = new Uint8Array(ksBytes);
    badKs[badKs.length - 2] ^= 0x01;
    writeFileSync(invTamperedKeystorePath, badKs);

    const invText = await sealTestInventory(
      S.passphrase,
      [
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
          id: '02-keypair',
          kind: 'stealth-keypair-v1',
          filename: 'ghostpay-stealth-keypair.json',
          sha256: hex0x(sha256(kpBytes)),
          byteLength: kpBytes.byteLength,
          required: true,
          chainId: S.chainId,
        },
        {
          id: '03-tags',
          kind: 'tag-archive-v1',
          filename: 'ghostpay-tags.gpa',
          sha256: hex0x(sha256(tagBytes)),
          byteLength: tagBytes.byteLength,
          required: false,
        },
      ],
      'Tor Browser ephemeral backup verification <test>',
    );
    const inventoryPath = join(dir, 'ghostpay-backup-inventory.json');
    writeFileSync(inventoryPath, invText, 'utf8');

    const paginatedRecords = Array.from({ length: 250 }, (_, i) => ({
      chainId: 11155111,
      createdAt: 1700000000000 + i,
      updatedAt: 1700000100000 + i,
      payload: {
        stealthAddress: `0x${(i + 1).toString(16).padStart(40, '0')}`,
        announcementId: `0x${'ab'.repeat(32)}:${i}`,
        logIndex: i,
        clientLabel: `Client #${i + 1}`,
      },
    }));
    const tagsPaginatedPath = join(dir, 'paginated-250-tags.gpa');
    writeFileSync(tagsPaginatedPath, await sealTestTagArchive(S.passphrase, paginatedRecords));

    const oversizedAnnouncementPath = join(dir, 'oversized-announcement.json');
    writeFileSync(oversizedAnnouncementPath, ' '.repeat(17_000), 'utf8');

    const dupDir1 = mkdtempSync(join(dir, 'inv-dup1-'));
    const dupDir2 = mkdtempSync(join(dir, 'inv-dup2-'));
    const invDupExtra1Path = join(dupDir1, 'extra-dup.json');
    const invDupExtra2Path = join(dupDir2, 'extra-dup.json');
    writeFileSync(invDupExtra1Path, '{}', 'utf8');
    writeFileSync(invDupExtra2Path, '{}', 'utf8');

    const fixtures = {
      keystorePath,
      keypairArchivePath,
      tamperedKeypairPath,
      tagsOfficialPath,
      tagsXssPath,
      tagsPaginatedPath,
      oversizedAnnouncementPath,
      inventoryPath,
      invKeystorePath,
      invKeypairPath,
      invTagsPath,
      invTamperedKeystorePath,
      invDupExtra1Path,
      invDupExtra2Path,
    };

    browser = await chromium.launch({
      headless: true,
      executablePath: CHROME_PATH,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    const desktop = await runViewportSuite(browser, htmlUrl, fixtures, { width: 1280, height: 844 });
    const mobile = await runViewportSuite(browser, htmlUrl, fixtures, { width: 390, height: 844 });

    console.log(JSON.stringify({
      ok: true,
      chrome: CHROME_PATH,
      builtHtmlSha256: sha256Hex,
      viewports: [desktop, mobile],
      scenariosPerViewport: 9,
    }, null, 2));
  } finally {
    if (browser !== undefined) await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
