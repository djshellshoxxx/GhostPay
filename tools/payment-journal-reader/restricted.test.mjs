import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { build } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('offline journal reader handles unavailable decryption and blocked file reads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ghostpay-restricted-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const html = join(dir, 'reader.html');
  execFileSync(process.execPath, [resolve(root, 'tools/payment-journal-reader/build.mjs'), html]);
  const browser = await chromium.launch({ executablePath: process.env.GHOSTPAY_CHROMIUM });
  t.after(() => browser.close());
  const context = await browser.newContext({
    offline: true, serviceWorkers: 'block', viewport: { width: 320, height: 640 },
  });
  // Supply the standalone HTML in memory. The main reader suite covers file:// navigation.
  const url = 'http://localhost/reader.html';
  await context.route(url, (route) => route.fulfill({ path: html, contentType: 'text/html' }));
  const requests = [];
  context.on('request', (request) => requests.push(request.url()));

  const blocked = await context.newPage();
  await blocked.addInitScript(() => Object.defineProperty(crypto, 'subtle', { value: undefined }));
  await blocked.goto(url);
  await expect(blocked.getByRole('status')).toContainText('WebCrypto');
  await expect(blocked.getByRole('status')).toContainText('offline');
  await expect(blocked.locator('input:visible, textarea:visible, button:visible')).toHaveCount(0);

  // Generate a synthetic journal with the app codec. No live wallet, storage or network.
  await build({
    configFile: false, root, logLevel: 'error', publicDir: false,
    build: {
      outDir: dir, emptyOutDir: false,
      lib: { entry: resolve(root, 'apps/web/src/lib/attemptJournalPortable.ts'), formats: ['es'], fileName: () => 'codec.mjs' },
    },
  });
  const { sealJournal } = await import(pathToFileURL(join(dir, 'codec.mjs')).href);
  const phrase = 'violet comet maple lantern';
  const attempt = {
    id: '00000000-0000-4000-8000-000000000001', key: '0x' + '1'.repeat(64),
    chainId: 84532, account: '0x' + '5'.repeat(40), kind: 'payment', status: 'unknown', createdAt: 1700000000001,
  };
  const journal = await sealJournal(phrase, async () => JSON.stringify([[attempt], []]));
  const page = await context.newPage();
  await page.addInitScript(() => {
    File.prototype.text = async () => { throw Error('sensitive file path'); };
  });
  await page.goto(url);
  const choose = () => page.locator('#journal-file').setInputFiles({
    name: 'personal.txt', mimeType: 'text/plain', buffer: Buffer.from(journal),
  });
  await choose();
  const status = page.getByRole('status');
  await expect(status).toContainText('paste');
  await expect(status).not.toContainText('sensitive file path');
  await expect(status).not.toContainText('personal.txt');
  const secret = page.locator('#passphrase');
  const evidence = page.locator('#evidence');
  await expect(secret).toBeHidden();
  await page.locator('summary').click();
  const paste = page.getByLabel('Paste encrypted journal text');
  const pasteText = (text) => paste.evaluate((input, text) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const event = new ClipboardEvent('paste', { clipboardData: data, cancelable: true });
    input.dispatchEvent(event);
    if (!event.defaultPrevented) throw Error('Pasted content was not suppressed');
  }, text);
  for (const invalid of ['\uFEFF' + journal, journal + '\r\n', ' ' + journal, 'other\n' + journal, journal.replace('.v1.', '.v2.')]) {
    await pasteText(invalid);
    await expect(paste).toHaveValue('');
    await expect(secret).toBeHidden();
    await expect(status).toContainText('Unable to open this journal');
  }
  // A file that finishes late must not overwrite a subsequent paste.
  await page.evaluate(() => {
    File.prototype.text = () => new Promise((resolve) => { window.finishRead = () => resolve('invalid'); });
  });
  await choose();
  await pasteText(journal);
  await page.evaluate(() => window.finishRead());
  await expect(paste).toHaveValue('');
  await secret.fill(phrase);
  await page.locator('#open-journal').click();
  await expect(evidence).toContainText('Active attempts (1)', { timeout: 30000 });
  await expect(evidence).toContainText('Dismissed payments (0)');
  await expect(evidence).toContainText(attempt.key);
  await expect(evidence).toContainText('payment · unknown');
  await expect(secret).toHaveValue('');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await pasteText('');
  await expect(status).toContainText('Cannot read the paste');
  await expect(evidence).toHaveText('');
  await expect(secret).toBeHidden();
  await pasteText(journal);
  await secret.fill(phrase);
  await choose();
  await expect(secret).toBeHidden();
  await expect(secret).toHaveValue('');
  await expect(page.locator('#open-journal')).toBeDisabled();
  await page.locator('#clear-journal').click();
  await expect(status).toHaveText('');
  assert.deepEqual(requests.filter((request) => request !== url), []);
});
