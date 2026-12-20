import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect, firefox, webkit } from '@playwright/test';
import { build } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));
const passphrase = 'violet comet maple lantern';
const account = '0x' + '5'.repeat(40);
const hex = (value) => '0x' + value.repeat(64);
const unknownKey = hex('1');
const submittedKey = hex('2');
const dismissedKey = hex('3');
const originalHash = hex('a');
const replacementHash = hex('b');
const lateHash = hex('c');

// Use the live export function with native IndexedDB and Web Locks on a fresh
// loopback origin. The fixture page is served entirely by Playwright.
async function exportBackup(browser) {
  const entry = resolve(root, 'apps/web/src/lib/duplicateAttemptJournal.ts');
  const bundle = await build({
    configFile: false, root, logLevel: 'error',
    resolve: { alias: {
      '@ghostpay/invoice-schema': resolve(root, 'packages/invoice-schema/src/index.ts'),
      '@ghostpay/ux-vault/portable': resolve(root, 'packages/ux-vault/src/portable.ts'),
    } },
    build: { write: false, lib: { entry, name: 'journal', formats: ['iife'] } },
  });
  const js = bundle[0].output.find((item) => item.type === 'chunk').code;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    await context.route('http://localhost/export', (route) => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><title>Synthetic GhostPay export</title>',
    }));
    const page = await context.newPage();
    await page.goto('http://localhost/export');
    await page.addScriptTag({ content: js });
    return await page.evaluate(async (fixture) => {
      const api = window.journal;
      const begin = (key) => api.withAttemptJournal((store) =>
        api.beginAttempt({ kind: 'payment', account: fixture.account, chainId: 84532, key }, store));
      await begin(fixture.unknownKey);
      const submitted = await begin(fixture.submittedKey);
      await api.withAttemptJournal((store) => api.finishAttempt(submitted, fixture.originalHash, store));
      await api.withAttemptJournal((store) =>
        api.addReplacement(submitted.id, fixture.originalHash, 37, fixture.replacementHash, store));
      const dismissed = await begin(fixture.dismissedKey);
      await api.clearAttemptLocked(dismissed.id, true);
      const backup = await api.exportAttemptJournal(fixture.passphrase);

      // Another tab's mirror may still hold the unknown record when a late
      // wallet response has already been durably retained after dismissal.
      await api.finishReturnedAttempt(dismissed, fixture.lateHash);
      localStorage.setItem(api.ATTEMPT_JOURNAL_KEY, JSON.stringify([dismissed]));
      const overlap = await api.exportAttemptJournal(fixture.passphrase);
      return { backup, overlap, repeatedId: dismissed.id };
    }, { account, unknownKey, submittedKey, dismissedKey, originalHash, replacementHash, lateHash, passphrase });
  } finally {
    await context.close();
  }
}

test('opens the application export offline and leaves the wallet and storage untouched', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostpay-reader-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const html = join(dir, 'reader.html');
  execFileSync(process.execPath, [resolve(root, 'tools/payment-journal-reader/build.mjs'), html]);

  const engines = {
    chromium: { type: chromium, executablePath: process.env.GHOSTPAY_CHROMIUM },
    firefox: { type: firefox, executablePath: process.env.GHOSTPAY_FIREFOX },
    webkit: { type: webkit, executablePath: process.env.GHOSTPAY_WEBKIT },
  };
  const name = process.env.GHOSTPAY_READER_BROWSER ?? 'chromium';
  assert.ok(Object.hasOwn(engines, name), 'Select chromium, firefox or webkit');
  const engine = engines[name];
  const browser = await engine.type.launch({ executablePath: engine.executablePath });
  t.after(() => browser.close());
  const { backup, overlap, repeatedId } = await exportBackup(browser);
  assert.ok(!backup.includes(account));
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  const requests = [];
  context.on('request', (request) => requests.push(request.url()));
  await context.addInitScript(() => {
    const calls = window.readerTestCalls = [];
    window.ethereum = { request: () => { calls.push('wallet request'); throw Error('offline'); } };
    window.addEventListener('eip6963:requestProvider', () => calls.push('wallet discovery'));
    for (const [prototype, methods] of [
      [Storage.prototype, ['setItem', 'removeItem', 'clear']],
      [IDBFactory.prototype, ['open', 'deleteDatabase']],
    ]) {
      for (const name of methods) {
        const original = prototype[name];
        prototype[name] = function (...args) {
          calls.push(name);
          return original.apply(this, args);
        };
      }
    }
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const url = pathToFileURL(html).href;
  await page.goto(url);
  const evidence = page.locator('#evidence');
  const password = page.locator('#passphrase');
  const open = async (contents, phrase) => {
    await page.locator('#journal-file').setInputFiles({
      name: 'payment-attempts.txt', mimeType: 'text/plain', buffer: Buffer.from(contents),
    });
    await password.fill(phrase);
    await page.locator('#open-journal').click();
    await expect(password).toHaveValue('');
  };

  await open(backup, passphrase);
  for (const text of [account, unknownKey, submittedKey, dismissedKey, originalHash, replacementHash, '37']) {
    await expect(evidence).toContainText(text, { timeout: 30000 });
  }
  await expect(evidence.getByRole('heading', { name: 'Active attempts (2)' })).toBeVisible();
  await expect(evidence.getByRole('heading', { name: 'Dismissed payments (1)' })).toBeVisible();
  const record = (key) => evidence.locator('article').filter({ hasText: key });
  await expect(record(unknownKey)).toContainText('unknown');
  await expect(record(submittedKey)).toContainText('submitted');
  await expect(record(dismissedKey)).toContainText('unknown');
  const tampered = backup.slice(0, -1) + (backup.endsWith('0') ? '1' : '0');
  for (const [data, phrase] of [[backup, 'different synthetic passphrase'], [tampered, passphrase]]) {
    await open(data, phrase);
    await expect(page.locator('#status')).toHaveText('Unable to open this journal. Check the file and passphrase.', { timeout: 30000 });
    await expect(evidence).toHaveText('');
    await expect(page.locator('body')).not.toContainText(originalHash);
  }
  await open(backup, passphrase);
  await expect(evidence).toContainText(originalHash, { timeout: 30000 });
  await page.locator('#clear-journal').click();
  await expect(evidence).toHaveText('');
  assert.equal(await page.locator('#journal-file').evaluate((input) => input.files.length), 0);
  // Inspect both saved views from a real stale-mirror export. The later
  // dismissed hash and earlier unknown active copy must both stay visible.
  await open(overlap, passphrase);
  await expect(page.locator('#open-journal')).toBeEnabled({ timeout: 30000 });
  await expect(evidence.locator('article').filter({ hasText: repeatedId })).toHaveCount(2);
  await expect(record(dismissedKey).filter({ hasText: 'submitted' })).toContainText(lateHash);
  await expect(record(dismissedKey).filter({ hasText: 'unknown' })).toHaveCount(1);
  await expect(page.locator('#overlap-warning')).toContainText(repeatedId);

  // Delay reading a valid file so Clear deterministically wins the race.
  await page.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function () {
      await new Promise((resolveRead) => { window.releaseReaderTest = resolveRead; });
      return read.call(this);
    };
  });
  await open(backup, passphrase);
  await page.waitForFunction(() => typeof window.releaseReaderTest === 'function');
  await page.locator('#clear-journal').click();
  await page.evaluate(() => window.releaseReaderTest());
  await expect(page.locator('#open-journal')).toBeEnabled();
  await expect(evidence).toHaveText('');
  await expect(page.locator('#status')).toHaveText('');
  assert.deepEqual(await page.evaluate(() => window.readerTestCalls), []);
  // Firefox can omit the initial file navigation from request events. In all
  // engines the reader must stay on that file and request no other resource.
  assert.equal(page.url(), url);
  assert.deepEqual(requests.filter((request) => request !== url), []);
  assert.deepEqual(errors, []);
});
