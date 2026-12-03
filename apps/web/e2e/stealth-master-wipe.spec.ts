import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { configureRpc, mockNetwork, type MockNetworkState } from './flowMocks';
import {
  announceNextYield,
  countDownloads,
  downloadKeystore,
  fillNewPassphrase,
  holdNext,
  importVectorSeller,
  installCryptoProbe,
  keysView,
  readProbe,
  releaseHold,
  throttleCpu,
  useKeystore,
  vectorLog,
} from './stealthExportFixtures';

// Spec 18 browser regression: wiping the loaded keys while the master backup is still being encrypted must discard the
// result. Recovered from the #632 lineage (stealth-export.spec.ts at 0036fe16), which was never merged. Production scrypt
// cost, the TEST-ONLY reference vector seller, and a throttled CPU so the click lands while the export KDF is running.
test.setTimeout(240_000);

const okNotice = (page: Page, text: string) => page.getByRole('note').filter({ hasText: text });

async function sellerWithKeystore(context: BrowserContext, page: Page): Promise<string> {
  const state: MockNetworkState = { logs: [vectorLog()] };
  await mockNetwork(context, state);
  await configureRpc(page);
  await page.goto('/');
  await importVectorSeller(page);
  return downloadKeystore(page);
}

test('wiping the keys while the master backup KDF runs discards the result: no download', async ({ context, page }) => {
  await installCryptoProbe(context);
  const keystore = await sellerWithKeystore(context, page);
  const downloads = countDownloads(page);
  const master = page.getByTestId('stealth-master-backup');
  await expect(master.getByRole('heading', { name: 'Master stealth key backup (encrypted)' })).toBeVisible();
  await useKeystore(master, keystore);
  await fillNewPassphrase(master);

  // Hold the end of re-authentication (its keystore decryption) to place the pointer on the wipe button.
  await holdNext(page, 'decrypt');
  const held = page.waitForEvent('console', { predicate: (m) => m.text() === 'gp-probe:decrypt-held', timeout: 120_000 });
  await master.getByTestId('stealth-master-download').click();
  await held;
  const wipe = keysView(page).getByRole('button', { name: 'Wipe keys from memory' });
  await wipe.scrollIntoViewIfNeeded();
  const box = await wipe.boundingBox();
  if (box === null) throw new Error('wipe button not laid out');
  // A slow CPU stretches the production-cost export KDF to seconds, as on a slow device.
  const cpu = await throttleCpu(context, page);
  const atRelease = await readProbe(page);
  const kdf = page.waitForEvent('console', { predicate: (m) => m.text() === 'gp-probe:kdf-yield', timeout: 120_000 });
  await announceNextYield(page);
  await releaseHold(page);
  await kdf;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(keysView(page).getByText('Keys wiped from memory.', { exact: true })).toBeVisible({ timeout: 120_000 });
  await cpu.restore();
  await page.waitForTimeout(5_000);

  const after = await readProbe(page);
  const atClick = after.yieldsAtClick.at(-1) ?? -1;
  // The click arrived after the export KDF had started and before it finished.
  expect(atClick).toBeGreaterThan(atRelease.yields);
  expect(after.yields).toBeGreaterThan(atClick);
  expect(downloads.names).toEqual([]);
  await expect(master).toHaveCount(0);
  await expect(okNotice(page, 'Master backup generated; download initiated. Keep and verify the saved file.')).toHaveCount(0);
  await expect(keysView(page).getByRole('button', { name: 'Generate new keys' })).toBeVisible();
});
