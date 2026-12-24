import { expect, test, type Page } from '@playwright/test';
import { mockNetwork } from './flowMocks';
import { countDownloads, fillNewPassphrase, importVectorSeller, keysView, saveVault, useVault } from './stealthExportFixtures';

interface MasterBackupTiming {
  yields: number;
  sealed: boolean;
  resume?: () => void;
}
declare global {
  interface Window {
    masterBackupTiming: MasterBackupTiming;
  }
}

/**
 * D11d (#632). Keep the production scrypt cost, browser encryption and UI. Pause at the first
 * host yield after vault decryption to put a real wipe inside the export KDF on slow and fast CPUs.
 * Observe completion only. No credential, key, plaintext or ciphertext crosses the test bridge.
 */
async function pauseMasterExport(page: Page): Promise<void> {
  await page.evaluate(() => {
    const timing: MasterBackupTiming = { yields: 0, sealed: false };
    window.masterBackupTiming = timing;
    let authenticated = false;
    const subtle = crypto.subtle;
    subtle.decrypt = async (...args: Parameters<SubtleCrypto['decrypt']>) => {
      const result = await SubtleCrypto.prototype.decrypt.call(subtle, ...args);
      authenticated = true;
      return result;
    };
    subtle.encrypt = async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      const result = await SubtleCrypto.prototype.encrypt.call(subtle, ...args);
      if (authenticated) timing.sealed = true;
      return result;
    };
    const pauseOnce = async (): Promise<void> => {
      if (!authenticated || timing.sealed) return;
      timing.yields++;
      if (timing.yields === 1) await new Promise<void>((resolve) => { timing.resume = resolve; });
    };
    // Follow the installed @noble/hashes nextTick implementation, including WebKit's timer path.
    const { scheduler } = window as unknown as { scheduler?: { yield?: () => Promise<void> } };
    if (typeof scheduler?.yield === 'function') {
      const next = scheduler.yield.bind(scheduler);
      scheduler.yield = async () => { await next(); await pauseOnce(); };
    } else {
      globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
        apply(target, receiver: unknown, args: unknown[]): unknown {
          const callback = args[0];
          if (authenticated && !timing.sealed && args[1] === 0 && typeof callback === 'function') {
            args[0] = function (this: unknown, ...values: unknown[]): void {
              void pauseOnce().then(() => { Reflect.apply(callback, this, values); });
            };
          }
          const handle: unknown = Reflect.apply(target, receiver, args);
          return handle;
        },
      });
    }
  });
}

test('wiping keys during master backup encryption prevents a stale download', async ({ context, page }) => {
  test.setTimeout(180_000);
  await mockNetwork(context, {});
  await page.goto('/');
  await importVectorSeller(page);
  await saveVault(page);
  const downloads = countDownloads(page);
  const master = page.getByTestId('stealth-master-backup');
  await expect(master.getByRole('heading', { name: 'Master stealth key backup (encrypted)' })).toBeVisible();
  await useVault(master);
  await fillNewPassphrase(master);
  await pauseMasterExport(page);
  await master.getByTestId('stealth-master-download').click();
  await page.waitForFunction(() => window.masterBackupTiming.resume !== undefined, undefined, { timeout: 60_000 });
  await keysView(page).getByRole('button', { name: 'Wipe keys from memory', exact: true }).click();
  await expect(keysView(page).getByText('Keys wiped from memory.', { exact: true })).toBeVisible();
  const whenWiped = await page.evaluate(() => {
    const timing = window.masterBackupTiming;
    if (!timing.resume || timing.sealed) throw new Error('Master backup was not waiting in the KDF');
    timing.resume();
    return timing.yields;
  });
  expect(whenWiped).toBeGreaterThan(0);
  await page.waitForFunction(() => window.masterBackupTiming.sealed, undefined, { timeout: 60_000 });
  // Observe the completed export and its application continuations before ruling out a late download.
  expect(await page.evaluate(() => window.masterBackupTiming.yields)).toBeGreaterThan(whenWiped);
  await expect(master).toHaveCount(0);
  await expect(page.getByText('Master backup generated; download initiated. Keep and verify the saved file.', { exact: true })).toHaveCount(0);
  await expect(keysView(page).getByRole('button', { name: 'Generate new keys' })).toBeVisible();
  expect(downloads.names).toEqual([]);
});
