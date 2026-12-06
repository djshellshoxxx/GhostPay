import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';

const host = '127.0.0.1';
const server = await createServer({
  mode: 'f18-fixture',
  server: { host, port: 0 },
});
let browser;
try {
  await server.listen();
  const address = server.httpServer?.address();
  assert(address && typeof address !== 'string');
  const origin = `http://${host}:${address.port}`;
  browser = await chromium.launch({ executablePath: process.env['GHOSTPAY_CHROMIUM'] });
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US' });
  const unexpected = [];
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    unexpected.push(url.origin);
    return route.abort();
  });
  await context.routeWebSocket('**/*', socket => {
    const url = new URL(socket.url());
    if (url.origin === `ws://${host}:${address.port}`) socket.connectToServer();
    else {
      unexpected.push(url.origin);
      socket.close();
    }
  });
  await context.addInitScript(() => {
    Object.defineProperty(window, 'ethereum', {
      value: {
        request() {
          document.documentElement.dataset.fixtureWalletRequest = 'true';
          throw new Error('Unexpected wallet request');
        },
      },
    });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(origin);
  const settings = page.getByRole('navigation', { name: 'Main' })
    .getByRole('button', { name: 'Settings', exact: true });
  await settings.press('Enter');
  const editor = page.getByRole('region', { name: 'Privacy profiles', exact: true });
  await expect(editor).toBeVisible();
  const preview = editor.getByRole('button', { name: 'Preview preset' });
  const save = editor.getByRole('button', { name: 'Save reviewed fixture preferences' });
  await preview.press('Enter');
  await expect(editor.getByRole('table', { name: 'Setting differences in this fixture' })
    .getByRole('row')).toHaveCount(5);
  await save.press('Enter');
  await expect(editor.getByRole('status')).toContainText('Current settings are Standard.');

  for (const preset of ['shielded', 'maximum']) {
    await editor.getByLabel('Privacy preset').selectOption(preset);
    await preview.click();
    await expect(save).toBeDisabled();
    await editor.getByRole('button', { name: 'Review weaker Custom settings' }).press('Enter');
    await expect(editor.getByRole('heading', { name: 'Review proposed settings' })).toBeFocused();
    await editor.getByRole('button', { name: 'Cancel proposal' }).press('Enter');
    await expect(preview).toBeFocused();
  }

  const role = page.getByLabel('Fixture role');
  const input = page.getByRole('textbox', { name: 'Import fixture preferences' });
  const review = page.getByRole('button', { name: 'Review imported preferences' });
  await input.fill('{"v":999}');
  await review.click();
  await expect(page.getByText('E_CONFIG_VERSION', { exact: true })).toBeVisible();
  await role.selectOption('seller');
  await expect(editor).toHaveCount(1);
  await expect(editor.getByRole('status')).toContainText('no saved preferences');
  await expect(input).toHaveValue('');
  await role.selectOption('payer');
  await expect(input).toHaveValue('{"v":999}');
  await expect(editor.getByRole('status')).toContainText('Current settings are Standard.');
  await input.fill('{"v":1,"preset":"standard","values":{},"acks":[]}');
  await review.press('Enter');
  await expect(page.getByText('E_CONFIG_VERSION', { exact: true })).toHaveCount(0);
  await expect(editor.getByRole('heading', { name: 'Review proposed settings' })).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-fixture-wallet-request', 'true');
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log(`Dormant F18 fixture passed in Chromium ${browser.version()}.`);
} finally {
  try {
    await browser?.close();
  } finally {
    await server.close();
  }
}
