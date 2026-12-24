import { expect, test, type Page } from '@playwright/test';
import { generateKeys } from './helpers';

async function saveDelay(page: Page, seconds: 0 | 30 | 60) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Clear copied invoice links and other sensitive data').selectOption(String(seconds));
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  if (seconds === 0) {
    // Turning the clipboard timer off weakens a protection, so Settings asks to confirm the reviewed change first.
    const dialog = page.getByRole('alertdialog', { name: 'Confirm weaker privacy settings' });
    await expect(dialog).toContainText('turn off its 60-second timer');
    await dialog.getByRole('button', { name: 'Save the weaker settings', exact: true }).click();
  }
  await expect(page.getByText('Settings saved.', { exact: true })).toBeVisible();
}

async function mockClipboard(page: Page) {
  return page.evaluateHandle(() => {
    const state = { value: '', reads: 0, writes: 0 };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: () => { state.reads++; return Promise.resolve(state.value); },
      writeText: (value: string) => { state.writes++; state.value = value; return Promise.resolve(); },
    } });
    return state;
  });
}

test('seller address and pairing config share the saved delay across navigation', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  await saveDelay(page, 30);
  await page.reload();
  const meta = await generateKeys(page);
  const config = await page.getByLabel('Same config as text').inputValue();
  const clipboard = await mockClipboard(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  await page.getByRole('button', { name: 'Copy meta-address', exact: true }).click();
  expect(await clipboard.evaluate((state, text) => state.value === text, meta)).toBe(true);
  await page.clock.fastForward(29_999);
  await page.getByRole('button', { name: 'Copy config text', exact: true }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Home', exact: true }).click();
  await page.clock.fastForward(1);
  expect(await clipboard.evaluate((state, text) => state.reads === 0 && state.value === text, config)).toBe(true);
  await page.clock.fastForward(29_999);
  expect(await clipboard.evaluate((state) => state.value === '' && state.writes === 3)).toBe(true);
});

test('saving Off after leaving Seller keys cancels its outstanding clipboard check', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  await saveDelay(page, 60);
  const meta = await generateKeys(page);
  const clipboard = await mockClipboard(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  await page.getByRole('button', { name: 'Copy meta-address', exact: true }).click();
  await saveDelay(page, 0);
  await page.clock.fastForward(60_001);
  expect(await clipboard.evaluate((state, text) => state.reads === 0 && state.writes === 1 && state.value === text, meta)).toBe(true);
});

test('a clear refused while the tab was unfocused is retried once at the next click, and never touches newer content', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  await saveDelay(page, 30);
  const meta = await generateKeys(page);
  const clipboard = await page.evaluateHandle(() => {
    const state = { value: '', refuse: true, reads: 0, writes: 0 };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: () => {
        state.reads++;
        return state.refuse ? Promise.reject(new DOMException('Document is not focused', 'NotAllowedError')) : Promise.resolve(state.value);
      },
      writeText: (value: string) => { state.writes++; state.value = value; return Promise.resolve(); },
    } });
    return state;
  });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  await page.getByRole('button', { name: 'Copy meta-address', exact: true }).click();
  await page.clock.fastForward(30_000);
  await expect.poll(() => clipboard.evaluate((state) => state.reads)).toBe(1);
  expect(await clipboard.evaluate((state, text) => state.value === text && state.writes === 1, meta)).toBe(true);
  await clipboard.evaluate((state) => { state.refuse = false; });
  await page.keyboard.press('Escape');
  await page.keyboard.down('Shift');
  await page.keyboard.up('Shift');
  expect(await clipboard.evaluate((state, text) => state.reads === 1 && state.value === text && state.writes === 1, meta)).toBe(true);
  await page.getByRole('heading', { level: 1 }).first().click();
  await expect.poll(() => clipboard.evaluate((state) => state.value)).toBe('');

  await clipboard.evaluate((state) => { state.refuse = true; });
  await page.getByRole('button', { name: 'Copy config text', exact: true }).click();
  const writesAfterSecondCopy = await clipboard.evaluate((state) => state.writes);
  const readsBeforeTimeout = await clipboard.evaluate((state) => state.reads);
  await page.clock.fastForward(30_000);
  await expect.poll(() => clipboard.evaluate((state) => state.reads)).toBe(readsBeforeTimeout + 1);
  const readsAfterRefusal = await clipboard.evaluate((state) => state.reads);
  await clipboard.evaluate((state) => { state.value = 'copied later elsewhere'; state.refuse = false; });
  await page.getByRole('heading', { level: 1 }).first().click();
  await expect.poll(() => clipboard.evaluate((state) => state.reads)).toBeGreaterThan(readsAfterRefusal);
  expect(await clipboard.evaluate((state) => ({ value: state.value, writes: state.writes }))).toEqual({
    value: 'copied later elsewhere',
    writes: writesAfterSecondCopy,
  });
});
