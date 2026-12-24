import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { privateKeyToAddress } from 'viem/accounts';
import { createInvoice, generateKeys, ORIGIN } from './helpers';

const lean = process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] === 'lean';
const PASS_A = 'violet comet maple lantern harbor';
const WRONG_PASS = 'not the passphrase here either';

interface StandaloneRecovery {
  readonly inspectSellerKeystore: (text: string) => { readonly header: { readonly metaAddress: string; readonly signer: string } };
  readonly decryptSellerKeystore: (
    text: string,
    passphrase: string,
  ) => Promise<{ readonly spendingKey: Uint8Array; readonly viewingKey: Uint8Array }>;
  readonly wipe: (...buffers: (Uint8Array | undefined)[]) => void;
  readonly main: (
    argv: readonly string[],
    streams: { readonly stdin: NodeJS.ReadableStream; readonly stdout: NodeJS.WritableStream; readonly stderr: NodeJS.WritableStream },
  ) => Promise<number>;
}

const RECOVERY_URL = new URL('../../../scripts/recovery/stealth-export-recover.mjs', import.meta.url).href;
const loadRecovery = async (): Promise<StandaloneRecovery> => (await import(RECOVERY_URL)) as StandaloneRecovery;

const keysView = (page: Page): Locator => page.locator('section[aria-labelledby="keys-h"]');

function tamperKeystoreCiphertext(text: string): string {
  const parsed = JSON.parse(text) as { ciphertext: string };
  const c = parsed.ciphertext;
  const tampered = (c.startsWith('0') ? '1' : '0') + c.slice(1);
  return JSON.stringify({ ...parsed, ciphertext: tampered }, null, 2);
}

async function exportKeystoreDownload(page: Page, passphrase: string): Promise<{ text: string; suggestedFilename: string }> {
  const view = keysView(page);
  await view.getByLabel('Passphrase (at least 14 characters)', { exact: true }).fill(passphrase);
  await view.getByLabel('Repeat passphrase', { exact: true }).fill(passphrase);
  const stepUp = view.locator('input[name="ghostpay-step-up-export"]');
  if (await stepUp.isVisible()) await stepUp.fill(passphrase);
  const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
  await view.getByRole('button', { name: 'Download encrypted keystore' }).click();
  const downloaded = await downloadPromise;
  const diskPath = await downloaded.path();
  if (diskPath === null) throw new Error('Downloaded keystore path was null');
  return { text: await readFile(diskPath, 'utf8'), suggestedFilename: downloaded.suggestedFilename() };
}

test.describe('C04 real-browser encrypted backup and independent recovery QA', () => {
  test.setTimeout(180_000);

  test('downloads real keystore, enforces verify refusal/acceptance, and completes standalone CLI scheme-1 recovery', async ({ page }) => {
    await page.goto('/');
    const meta = await generateKeys(page);
    const view = keysView(page);
    const signer = ((await view.locator('code', { hasText: /^0[23][0-9a-f]{64}$/ }).textContent()) ?? '').trim();
    expect(signer).toMatch(/^0[23][0-9a-f]{64}$/);

    const { text, suggestedFilename } = await exportKeystoreDownload(page, PASS_A);
    expect(suggestedFilename).toBe('ghostpay-keystore.json');
    await expect(view.getByText(/^Encrypted keystore downloaded\./)).toBeVisible();

    if (!lean) {
      await expect(page.getByTestId('backup-item-keys').getByRole('status').first()).toContainText('Downloaded, not verified');
      await expect(page.getByText('This backup is not verified yet')).toBeVisible();
    }

    // Wrong passphrase refusal keeps backup unverified
    const fileInput = view.getByLabel('Downloaded keystore file', { exact: true });
    await fileInput.setInputFiles({ name: 'ghostpay-keystore.json', mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });
    await view.getByLabel('Keystore passphrase', { exact: true }).fill(WRONG_PASS);
    await view.getByRole('button', { name: 'Verify backup', exact: true }).click();
    await expect(view.getByRole('alert')).toBeVisible({ timeout: 60_000 });

    // Tampered ciphertext refusal keeps backup unverified
    await fileInput.setInputFiles({
      name: 'ghostpay-keystore.json',
      mimeType: 'application/json',
      buffer: Buffer.from(tamperKeystoreCiphertext(text), 'utf8'),
    });
    await view.getByLabel('Keystore passphrase', { exact: true }).fill(PASS_A);
    await view.getByRole('button', { name: 'Verify backup', exact: true }).click();
    await expect(view.getByRole('alert')).toBeVisible({ timeout: 60_000 });
    if (!lean) {
      await expect(page.getByTestId('backup-item-keys').getByRole('status').first()).toContainText('Downloaded, not verified');
    }

    // Genuine saved keystore + right passphrase clears unverified gate
    await fileInput.setInputFiles({ name: 'ghostpay-keystore.json', mimeType: 'application/json', buffer: Buffer.from(text, 'utf8') });
    await view.getByLabel('Keystore passphrase', { exact: true }).fill(PASS_A);
    await view.getByRole('button', { name: 'Verify backup', exact: true }).click();
    await expect(view.getByText(/^Backup verified:/)).toBeVisible({ timeout: 60_000 });
    if (!lean) {
      await expect(page.getByTestId('backup-item-keys').getByRole('status').first()).toContainText('Done');
      await expect(page.getByText('This backup is not verified yet')).toHaveCount(0);
    }

    // Standalone zero-GhostPay recovery script recovers a scheme-1 payment key directly from saved file on disk
    const recovery = await loadRecovery();
    expect(recovery.inspectSellerKeystore(text).header).toMatchObject({ metaAddress: meta, signer });

    const dir = await mkdtemp(join(tmpdir(), 'gp-c04-e2e-'));
    try {
      const savedPath = join(dir, 'ghostpay-keystore.json');
      await writeFile(savedPath, text, 'utf8');

      const payment = deriveStealthPayment(meta);
      const announcement = {
        ephemeralPublicKey: `0x${bytesToHex(payment.ephemeralPublicKey)}`,
        stealthAddress: payment.stealthAddress,
        metadata: `0x${bytesToHex(payment.metadataPrefix)}`,
      };

      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      stdout.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));
      stderr.on('data', (c: Buffer) => errChunks.push(c.toString('utf8')));
      const stdin = PassThrough.from([Buffer.from(`${PASS_A}\n`, 'utf8')]);
      Object.assign(stdin, { isTTY: false });

      const exitCode = await recovery.main(
        [
          savedPath,
          '--expected-meta-address',
          meta,
          '--scan-announcement',
          JSON.stringify(announcement),
          '--reveal-private-keys',
        ],
        { stdin, stdout, stderr },
      );
      expect(exitCode, errChunks.join('')).toBe(0);

      const rawOutput = outChunks.join('');
      const sellerSecrets = await recovery.decryptSellerKeystore(text, PASS_A);
      let spendHex: string;
      let viewHex: string;
      try {
        spendHex = bytesToHex(sellerSecrets.spendingKey);
        viewHex = bytesToHex(sellerSecrets.viewingKey);
      } finally {
        recovery.wipe(sellerSecrets.spendingKey, sellerSecrets.viewingKey);
      }
      expect(rawOutput).not.toContain(PASS_A);
      expect(rawOutput).not.toContain(spendHex);
      expect(rawOutput).not.toContain(viewHex);
      expect(rawOutput).not.toContain('"spendingKey"');
      expect(rawOutput).not.toContain('"viewingKey"');
      expect(rawOutput).not.toContain('"signingKey"');

      const parsed = JSON.parse(rawOutput) as {
        metaAddress: string;
        signer: string;
        announcements: { owned: boolean; stealthAddress: string; privateKey?: `0x${string}` }[];
      };
      expect(parsed.metaAddress).toBe(meta);
      expect(parsed.signer).toBe(signer);
      expect(parsed.announcements).toHaveLength(1);
      expect(parsed.announcements[0]?.owned).toBe(true);
      expect(parsed.announcements[0]?.stealthAddress).toBe(payment.stealthAddress);
      expect(parsed.announcements[0]?.privateKey).toMatch(/^0x[0-9a-f]{64}$/);
      expect(privateKeyToAddress(parsed.announcements[0]!.privateKey!).toLowerCase()).toBe(
        payment.stealthAddress.toLowerCase(),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('refuses tamper/wrong-pass on import and restores signing identity into a clean browser profile', async ({ browser, page }) => {
    await page.goto('/');
    const originalMeta = await generateKeys(page);
    const originalSigner = ((await keysView(page).locator('code', { hasText: /^0[23][0-9a-f]{64}$/ }).textContent()) ?? '').trim();
    const { text } = await exportKeystoreDownload(page, PASS_A);

    const freshContext = await browser.newContext({ baseURL: ORIGIN, serviceWorkers: 'block', acceptDownloads: true });
    try {
      const freshPage = await freshContext.newPage();
      await freshPage.goto('/');
      await freshPage.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Seller keys' }).click();
      const freshKeys = keysView(freshPage);
      const importPanel = freshKeys.locator('details', { has: freshPage.locator('summary', { hasText: 'Import an encrypted keystore' }) });
      await importPanel.locator('summary').click();

      const importFile = importPanel.getByLabel('Keystore file', { exact: true });
      const importPass = importPanel.getByLabel('Passphrase', { exact: true });
      const decryptBtn = importPanel.getByRole('button', { name: 'Decrypt and load' });

      // Tampered file fails closed with no identity loaded
      await importFile.setInputFiles({
        name: 'ghostpay-keystore.json',
        mimeType: 'application/json',
        buffer: Buffer.from(tamperKeystoreCiphertext(text), 'utf8'),
      });
      await importPass.fill(PASS_A);
      await decryptBtn.click();
      await expect(freshKeys.getByRole('alert')).toBeVisible({ timeout: 60_000 });
      await expect(freshKeys.locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);

      // Wrong passphrase on valid file fails closed and clears passphrase field
      await importFile.setInputFiles({
        name: 'ghostpay-keystore.json',
        mimeType: 'application/json',
        buffer: Buffer.from(text, 'utf8'),
      });
      await importPass.fill(WRONG_PASS);
      await decryptBtn.click();
      await expect(importPass).toHaveValue('', { timeout: 60_000 });
      await expect(freshKeys.getByRole('alert')).toBeVisible({ timeout: 60_000 });
      await expect(freshKeys.locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);

      // Genuine keystore + passphrase restores identity and live invoice signing
      await importFile.setInputFiles({
        name: 'ghostpay-keystore.json',
        mimeType: 'application/json',
        buffer: Buffer.from(text, 'utf8'),
      });
      await importPass.fill(PASS_A);
      await decryptBtn.click();
      await expect(freshKeys.getByText('Keystore decrypted; keys are in memory.', { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(freshKeys.locator('code', { hasText: /^st:eth:0x/ })).toHaveText(originalMeta);
      await expect(freshKeys.locator('code', { hasText: /^0[23][0-9a-f]{64}$/ })).toHaveText(originalSigner);

      const signedInvoiceLink = await createInvoice(freshPage);
      expect(signedInvoiceLink.startsWith(`${ORIGIN}/#gpi=v1.`)).toBe(true);
    } finally {
      await freshContext.close();
    }
  });

  test('exports real .gpa archive, refuses wrong passphrase and tampered bytes, and applies genuine import', async ({ page }) => {
    test.skip(lean, 'tag archives are intentionally omitted from the lean profile');
    await page.goto('/');
    await generateKeys(page);

    const tags = page.getByTestId('backup-item-tags');
    await tags.getByLabel('Archive passphrase (at least 14 characters)').fill(PASS_A);
    await tags.getByLabel('Repeat archive passphrase').fill(PASS_A);
    await tags.getByLabel('Include scan history').uncheck();
    const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
    await tags.getByRole('button', { name: 'Download encrypted tag archive' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('ghostpay-tags.gpa');
    const gpaPath = await download.path();
    if (gpaPath === null) throw new Error('Tag archive download path was null');
    const gpaBytes = await readFile(gpaPath);

    const archiveInput = tags.getByLabel('Archive file', { exact: true });
    const passInput = tags.getByLabel('Archive passphrase', { exact: true });
    const previewBtn = tags.getByRole('button', { name: 'Decrypt and preview', exact: true });
    const applyBtn = tags.getByRole('button', { name: 'Apply import', exact: true });

    // Wrong passphrase refusal
    await archiveInput.setInputFiles({ name: 'ghostpay-tags.gpa', mimeType: 'application/octet-stream', buffer: gpaBytes });
    await passInput.fill(WRONG_PASS);
    await previewBtn.click();
    await expect(tags.getByRole('alert')).toBeVisible({ timeout: 60_000 });
    await expect(applyBtn).toHaveCount(0);

    // Tampered archive refusal (flip a tag/ciphertext byte)
    const tamperedBytes = Buffer.from(gpaBytes);
    tamperedBytes[tamperedBytes.length - 8] = (tamperedBytes[tamperedBytes.length - 8] ?? 0) ^ 0xff;
    await archiveInput.setInputFiles({ name: 'ghostpay-tags.gpa', mimeType: 'application/octet-stream', buffer: tamperedBytes });
    await passInput.fill(PASS_A);
    await previewBtn.click();
    await expect(tags.getByRole('alert')).toBeVisible({ timeout: 60_000 });
    await expect(applyBtn).toHaveCount(0);

    // Valid archive decrypt + preview + apply
    await archiveInput.setInputFiles({ name: 'ghostpay-tags.gpa', mimeType: 'application/octet-stream', buffer: gpaBytes });
    await passInput.fill(PASS_A);
    await previewBtn.click();
    await expect(applyBtn).toBeVisible({ timeout: 60_000 });
    await applyBtn.click();
    await expect(tags.getByText(/Imported: 0 added, 0 updated, 0 removed/)).toBeVisible();
    await expect(applyBtn).toHaveCount(0);
  });

  test('does not leak passphrase or decrypted private keys into web storage or DOM across reload', async ({ page }) => {
    await page.goto('/');
    await generateKeys(page);
    const { text } = await exportKeystoreDownload(page, PASS_A);

    const view = keysView(page);
    await view.getByLabel('Downloaded keystore file', { exact: true }).setInputFiles({
      name: 'ghostpay-keystore.json',
      mimeType: 'application/json',
      buffer: Buffer.from(text, 'utf8'),
    });
    await view.getByLabel('Keystore passphrase', { exact: true }).fill(PASS_A);
    await view.getByRole('button', { name: 'Verify backup', exact: true }).click();
    await expect(view.getByText(/^Backup verified:/)).toBeVisible({ timeout: 60_000 });

    const recovery = await loadRecovery();
    const pair = await recovery.decryptSellerKeystore(text, PASS_A);
    let spendHex: string;
    let viewHex: string;
    try {
      spendHex = bytesToHex(pair.spendingKey);
      viewHex = bytesToHex(pair.viewingKey);
    } finally {
      recovery.wipe(pair.spendingKey, pair.viewingKey);
    }

    const readSnapshot = () =>
      page.evaluate(() => {
        const entries = (store: Storage): [string, string][] =>
          Array.from({ length: store.length }, (_, i) => {
            const k = store.key(i) ?? '';
            return [k, store.getItem(k) ?? ''];
          });
        return {
          local: JSON.stringify(entries(localStorage)),
          session: JSON.stringify(entries(sessionStorage)),
          bodyText: document.body.innerText,
        };
      });

    const beforeReload = await readSnapshot();
    await page.reload();
    const afterReload = await readSnapshot();

    for (const snapshot of [beforeReload, afterReload]) {
      for (const secret of [PASS_A, spendHex, viewHex]) {
        expect(snapshot.local).not.toContain(secret);
        expect(snapshot.session).not.toContain(secret);
        expect(snapshot.bodyText).not.toContain(secret);
      }
    }
  });
});
