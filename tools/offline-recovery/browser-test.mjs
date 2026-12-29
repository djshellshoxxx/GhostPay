#!/usr/bin/env node
// Real-browser offline QA for the standalone GhostPay Offline Recovery Utility.
// Builds the single-file HTML into a temporary directory, opens it via file:// in headless
// Google Chrome (offline) at both desktop (1280x844) and mobile (390x844) viewports,
// enforces zero network requests, zero storage writes, zero console/page errors,
// and verifies the recovery and failure workflows below.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// Only the test harness imports the production writers. The built reader
// remains independent and never needs a GhostPay installation at runtime.
import { buildInventoryEntry, createBackupInventory, createTagArchiveApi, sealBackupInventory } from '@ghostpay/ux-vault/portable';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { chromium } from 'playwright';

import { buildOfflineRecoveryHtml } from './build.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const CHROME_PATH = process.env.GHOSTPAY_CHROMIUM || chromium.executablePath();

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

function sealTestTagArchive(passphrase, records) {
  return createTagArchiveApi().encodeArchive({
    createdAt: 1700000999000,
    keyVersion: 1,
    records,
    history: { '11155111': 'opaque-encrypted-history' },
  }, passphrase, { N: 16384 });
}

async function runViewportSuite(browser, htmlUrl, fixtures, viewport) {
  const label = `${viewport.width}x${viewport.height}`;
  const scriptsOff = await browser.newContext({ viewport, offline: true, javaScriptEnabled: false, serviceWorkers: 'block' });
  try {
    const requests = [];
    scriptsOff.on('request', (request) => requests.push(request.url()));
    const fallback = await scriptsOff.newPage();
    await fallback.goto(htmlUrl);
    const notice = fallback.getByRole('main', { name: 'Scripts are off' });
    assert.equal(await notice.isVisible(), true);
    const guidance = await notice.innerText();
    assert.match(guidance, /This page needs JavaScript/);
    assert.match(guidance, /Do not lower Tor Browser's security level/);
    assert.match(guidance, /do not install an extension/);
    assert.match(guidance, /different browser on this computer/);
    assert.match(guidance, /switch the network off before you type the passphrase/);
    assert.equal(await notice.locator('a, script, style, img, link, form, input, iframe').count(), 0);
    assert.equal(await fallback.locator('input:visible, button:visible, textarea:visible').count(), 0);
    assert.equal(await fallback.isVisible('#status'), false);
    assert.equal(await fallback.isVisible('#inventory-output'), false);
    assert.ok(await fallback.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    assert.deepEqual(requests.filter((url) => url !== htmlUrl), []);
  } finally {
    await scriptsOff.close();
  }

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
  assert.equal(await page.locator('#panel-recover [aria-pressed="true"]').count(), 0, 'Switching panels must hide revealed keys');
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

  // Editing an announcement must invalidate both the visible key and any stale result.
  await page.fill('#derive-json', '{}');
  assert.equal(await page.locator('#derive-output [data-secret-display]').count(), 0);

  // --- Scenario 2: Unlock Spec 18 Stealth Keypair v1 archive -> verify count, addresses, reveal, payer warning ---
  await page.click('#tab-recover');
  await page.setInputFiles('#recovery-file', fixtures.keypairArchivePath);
  await page.waitForSelector('#detected-box:not([hidden])');
  assert.ok((await page.textContent('#detected-details')).includes('Encrypted Stealth Payment Keys (v1)'));

  assert.ok((await page.textContent('#derive-master-status')).includes('No master keys unlocked yet'), 'New file must release previous master keys');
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

  await page.click('#recovery-options > summary');
  await page.fill('#expected-chain', '1');
  assert.equal(await page.locator('#recovery-output [data-secret-display]').count(), 0, 'Editing the expected chain must remove stale verified keys');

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
  await page.setInputFiles('#recovery-file', {
    name: 'future.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"ghostpay-stealth-master-v2"}'),
  });
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('unsupportedVersion'));
  assert.equal(await page.isVisible('#recovery-passphrase'), false);
  assert.equal(await page.isDisabled('#recovery-submit'), true);
  // A payment attempts journal is not a recovery backup: fixed wrong-tool guidance, no passphrase prompt.
  const journalDomain = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';
  const journalGuidance = 'wrongTool: this is an encrypted payment attempts journal, not a recovery backup. '
    + 'Open it with the offline payment journal reader. A missing record cannot show that a payment failed.';
  await page.setInputFiles('#recovery-file', {
    name: 'ghostpay-wallet-attempts.txt', mimeType: 'text/plain', buffer: Buffer.from(journalDomain + 'ab'.repeat(60)),
  });
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('wrongTool'));
  assert.equal(await page.textContent('#status'), journalGuidance, `[${label}] journal guidance must be the fixed message`);
  assert.equal(await page.isVisible('#recovery-passphrase'), false, `[${label}] journal must not prompt for a passphrase`);
  assert.equal(await page.isDisabled('#recovery-submit'), true);
  assert.equal(await page.isVisible('#detected-box'), true);
  const journalRows = await page.locator('#detected-details .kv-row').evaluateAll((rows) => rows.map((row) => [
    row.querySelector('.kv-label')?.textContent, row.querySelector('.kv-text, .kv-value')?.textContent,
  ]));
  assert.deepEqual(
    journalRows.find(([key]) => key === 'Detected Format'),
    ['Detected Format', 'Encrypted Payment Attempts Journal (not a recovery backup)'],
    `[${label}] Detected Format row missing for journal: ${JSON.stringify(journalRows)}`,
  );
  assert.equal(await page.locator('#recovery-output *').count(), 0, `[${label}] journal must produce no recovery output`);
  // A near-miss prefix is not a journal: the generic message stays and never names the journal reader.
  await page.setInputFiles('#recovery-file', {
    name: 'ghostpay-wallet-attempts.txt', mimeType: 'text/plain', buffer: Buffer.from(journalDomain.replace('.v1.', '.v2.') + 'ab'.repeat(60)),
  });
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('invalidFile'));
  assert.doesNotMatch(await page.textContent('#status'), /journal/i);
  assert.equal(await page.isVisible('#recovery-passphrase'), false);
  // An inventory selected in Step 1 must use the same file and controls as Step 3.
  await page.setInputFiles('#recovery-file', fixtures.inventoryPath);
  await page.waitForSelector('#panel-inventory:not([hidden])');
  assert.equal(await page.locator('#inventory-file').evaluate((input) => input.files.length), 1);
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
  const matchReport = await page.textContent('#inventory-output');
  assert.match(matchReport, /Required checksums matched/);
  assert.match(matchReport, /restore/i);
  assert.doesNotMatch(matchReport, /safe to close/i);
  assert.equal(await page.locator('[data-inventory-status="verified"]').count(), 3);

  await page.check('#inventory-strict-extra');
  assert.equal(await page.locator('#inventory-output .banner-ok').count(), 0, 'Changing verification policy must clear the old verdict');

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

  // A second directory can contain another real backup with the same fixed name. Adding is explicit.
  await page.setInputFiles('#inventory-file', fixtures.multiInventoryPath);
  await page.fill('#inventory-passphrase', S.passphrase);
  await page.click('#inventory-unlock');
  await page.waitForSelector('#inventory-verify-section:not([hidden])');
  assert.equal(await page.isDisabled('#inventory-add-files'), true);
  await page.setInputFiles('#inventory-backup-files', [fixtures.invKeystorePath, fixtures.invKeypairPath, fixtures.invTagsPath]);
  await page.waitForSelector('#inventory-add-files:enabled');
  await page.setInputFiles('#inventory-add-files', fixtures.otherTagsPath);
  await page.click('#inventory-verify-btn');
  await page.waitForSelector('#inventory-output .banner-ok');
  assert.equal(await page.locator('[data-inventory-status="verified"]').count(), 4);
  assert.equal(await page.locator('#inventory-add-files').evaluate(input => input.files.length), 0);
  assert.equal(await page.locator('#inventory-backup-files').evaluate(input => input.files.length), 0);
  // A failed addition must retire the previous verdict without losing the four saved digests.
  for (const failure of ['unreadable', 'over-limit']) {
    const busy = await page.locator('#inventory-add-files').evaluate((input, mode) => {
      const batch = new DataTransfer();
      const file = new File(['synthetic'], 'extra.json');
      for (let i = 0; i < (mode === 'over-limit' ? 1024 : 1); i++) batch.items.add(file);
      input.files = batch.files;
      if (mode === 'unreadable') input.files[0].arrayBuffer = async () => { throw new Error('read failed'); };
      input.dispatchEvent(new Event('change'));
      return input.disabled && document.getElementById('inventory-verify-btn').disabled;
    }, failure);
    if (failure === 'unreadable') assert.equal(busy, true, 'Add and Verify must be disabled during a read');
    await page.waitForSelector('#inventory-add-files:enabled');
    assert.match(await page.textContent('#status'), failure === 'over-limit' ? /too many files/ : /Could not process/);
    assert.equal(await page.textContent('#inventory-file-count'), 'Selected files 4');
    assert.equal(await page.textContent('#inventory-output'), '');
    await page.click('#inventory-verify-btn');
    await page.waitForSelector('#inventory-output .banner-ok');
    assert.equal(await page.locator('[data-inventory-status="verified"]').count(), 4);
  }
  await page.setInputFiles('#inventory-add-files', fixtures.otherTagsPath);
  await page.click('#inventory-verify-btn');
  await page.waitForSelector('#inventory-output .banner-err');
  assert.equal(await page.locator('[data-duplicate-inputs-banner="true"]').count(), 1);
  await page.click('#inventory-clear-files');
  assert.equal(await page.isDisabled('#inventory-verify-btn'), true);
  assert.equal(await page.isDisabled('#inventory-add-files'), true);
  assert.equal(await page.textContent('#inventory-output'), '');

  await page.setInputFiles('#inventory-file', {
    name: 'future.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"ghostpay-backup-inventory-v2"}'),
  });
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('unsupportedVersion'));
  assert.equal(await page.isVisible('#inventory-passphrase'), false);
  assert.equal(await page.isDisabled('#inventory-unlock'), true);
  assert.equal(await page.isVisible('#inventory-verify-section'), false);

  // --- Scenario 5: Wrong passphrase & tampered ciphertext fail closed with zero secret leakage ---
  await page.click('#tab-recover');
  await page.setInputFiles('#recovery-file', fixtures.keystorePath);
  await page.fill('#recovery-passphrase', `${K.passphrase}-wrong`);
  await page.click('#recovery-submit');
  await page.waitForFunction(() => document.getElementById('status')?.textContent?.includes('wrongPassphraseOrModified'));
  assert.equal(await page.locator('#recovery-output').evaluate((n) => n.childNodes.length), 0);
  assert.equal(await page.inputValue('#recovery-passphrase'), '', 'Failed unlock must release the passphrase');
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
  // Replacing input cancels this result, but must not permit another costly
  // key derivation until the first one finishes.
  await page.fill('#expected-meta', K.otherSeller.metaAddress);
  assert.equal(await page.isDisabled('#recovery-submit'), true);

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

    const inventory = createBackupInventory({
      sessionProfile: 'tor-ephemeral',
      createdAt: '2026-12-17T06:00:00Z',
      entries: [
        buildInventoryEntry({
          id: '01-keystore', kind: 'seller-keystore-v1', filename: 'ghostpay-keystore.json',
          bytes: ksBytes, metaAddress: K.seller.metaAddress,
        }),
        buildInventoryEntry({
          id: '02-keypair', kind: 'stealth-keypair-v1', filename: 'ghostpay-stealth-keypair.json',
          bytes: kpBytes, chainId: S.chainId,
        }),
        buildInventoryEntry({
          id: '03-tags', kind: 'tag-archive-v1', filename: 'ghostpay-tags.gpa',
          bytes: tagBytes, required: false,
        }),
      ],
      notes: 'Tor Browser ephemeral backup verification <test>',
    });
    const invText = await sealBackupInventory(inventory, { passphrase: S.passphrase, N: 16384 });
    const inventoryPath = join(dir, 'ghostpay-backup-inventory.json');
    writeFileSync(inventoryPath, invText, 'utf8');

    const otherTagsPath = join(mkdtempSync(join(dir, 'other-tags-')), 'ghostpay-tags.gpa');
    const otherTags = hexToBytes(T.valid[1].archiveHex);
    writeFileSync(otherTagsPath, otherTags);
    const multi = createBackupInventory({
      sessionProfile: 'tor-ephemeral',
      createdAt: '2026-12-17T06:01:00Z',
      entries: [...inventory.entries, buildInventoryEntry({
        id: '04-tags', kind: 'tag-archive-v1', filename: 'ghostpay-tags.gpa', bytes: otherTags,
      })],
    });
    const multiInventoryPath = join(dir, 'multi-folder-inventory.json');
    writeFileSync(multiInventoryPath, await sealBackupInventory(multi, { passphrase: S.passphrase, N: 16384 }), 'utf8');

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
      multiInventoryPath,
      otherTagsPath,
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
    });

    const desktop = await runViewportSuite(browser, htmlUrl, fixtures, { width: 1280, height: 844 });
    const mobile = await runViewportSuite(browser, htmlUrl, fixtures, { width: 390, height: 844 });

    console.log(JSON.stringify({
      ok: true,
      chrome: CHROME_PATH,
      builtHtmlSha256: sha256Hex,
      viewports: [desktop, mobile],
      scenariosPerViewport: 10,
    }, null, 2));
  } finally {
    if (browser !== undefined) await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
