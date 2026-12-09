import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { configureRpc, mockNetwork, type MockNetworkState } from './flowMocks';
import {
  countDownloads,
  downloadKeystore,
  fillNewPassphrase,
  holdNext,
  importVectorSeller,
  installCryptoProbe,
  keysView,
  readProbe,
  releaseHold,
  useKeystore,
  vectorLog,
} from './stealthExportFixtures';

// Spec 18 browser regression: wiping the loaded keys while the master backup is being sealed must discard the result.
// Recovered from the #632 lineage (stealth-export.spec.ts at 0036fe16), which was never merged.
//
// The wipe is pinned INSIDE the export, not raced against it: the crypto probe holds the result of the AES-GCM seal
// (which runs after the production-cost scrypt KDF), so the export is suspended mid-operation with the page idle. The
// wipe click is then delivered and processed, and only afterwards is the seal released. Nothing depends on CPU speed
// or on counting scheduler yields. A download can only come from an export that ignored the wipe.
//
// Three independent protections discard that result: the key-holder guard in withSessionSecretsAsync, the final
// session check in exportMasterBackup, and the operation token in StealthExportMaster. Removing any ONE of them leaves
// this spec green (defence in depth); removing all three makes it red on the download assertion.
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

test('wiping the keys while the master backup is being sealed discards the result: no download', async ({ context, page }) => {
  await installCryptoProbe(context);
  const keystore = await sellerWithKeystore(context, page);
  const downloads = countDownloads(page);
  const master = page.getByTestId('stealth-master-backup');
  await expect(master.getByRole('heading', { name: 'Master stealth key backup (encrypted)' })).toBeVisible();
  await useKeystore(master, keystore);
  await fillNewPassphrase(master);
  const sealsBefore = (await readProbe(page)).encrypts;

  // Suspend the export at the end of its AES-GCM seal; re-authentication (a decryption) and the KDF have already run.
  await holdNext(page, 'encrypt');
  const held = page.waitForEvent('console', { predicate: (m) => m.text() === 'gp-probe:encrypt-held', timeout: 180_000 });
  await master.getByTestId('stealth-master-download').click();
  await held;

  // The export is mid-operation: one seal has run, nothing was offered yet, and the page is idle for the wipe click.
  expect((await readProbe(page)).encrypts).toBe(sealsBefore + 1);
  expect(downloads.names).toEqual([]);
  await keysView(page).getByRole('button', { name: 'Wipe keys from memory' }).click();
  await expect(keysView(page).getByText('Keys wiped from memory.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(master).toHaveCount(0);

  // Let the suspended export finish. A missing protection would hand the sealed file to the user within moments.
  await releaseHold(page);
  await page.waitForTimeout(3_000);
  expect(downloads.names).toEqual([]);
  await expect(okNotice(page, 'Master backup generated; download initiated. Keep and verify the saved file.')).toHaveCount(0);
  await expect(keysView(page).getByRole('button', { name: 'Generate new keys' })).toBeVisible();
});
