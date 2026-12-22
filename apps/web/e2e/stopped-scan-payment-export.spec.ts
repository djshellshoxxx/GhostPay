import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { toHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { RPC, configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState } from './flowMocks';
import { generateKeys } from './helpers';

const VAULT_PASS = 'synthetic vault plum meadow candle';
const EXPORT_PASS = 'synthetic export fern cobalt lantern';
const CHAIN_ID = 84532;

interface StandaloneDecoder {
  decryptKeypairFile(text: string, pass: string, options: { expectedChainId: number }): Promise<{
    header: { scope: string };
    payments: { privateKey: Uint8Array }[];
  }>;
}

test('a cancelled scan can export the selected payment keypair after vault reauthentication', async ({ page, context }) => {
  test.setTimeout(120_000);
  const state: MockNetworkState = {};
  await mockNetwork(context, state);
  await configureRpc(page);
  await page.goto('/');
  const { mine } = stageVerifiedErc20Payment(state, await generateKeys(page));
  await page.getByLabel('New vault passphrase (14+ characters)').fill(VAULT_PASS);
  await page.getByLabel('Repeat vault passphrase').fill(VAULT_PASS);
  await page.getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
  await expect(page.getByRole('main').getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true })).toBeVisible({ timeout: 60_000 });

  // The fixture head is 500 and its finality depth is 100. A 100-block scan window puts the payment (block 120) in
  // the second window. The private scan journal publishes observations when the run ends, so the third window's
  // log request is held: Cancel then always acts on a live scan that already read the payment.
  let windowHeld = false;
  let release!: () => void;
  const resume = new Promise<void>((resolve) => { release = resolve; });
  const codeReads: unknown[][] = [];
  let stopped = false;
  await context.route(`${RPC}/**`, async (route) => {
    if (route.request().method() === 'POST') {
      const { method, params } = route.request().postDataJSON() as { method: string; params: { fromBlock?: string }[] };
      if (method === 'eth_getLogs' && BigInt(params[0]?.fromBlock ?? '0x0') >= 200n) {
        windowHeld = true;
        await resume;
      }
      if (stopped && method === 'eth_getCode') codeReads.push(params);
    }
    await route.fallback();
  });
  await page.evaluate(() => { window.localStorage.setItem('ghostpay.scanPrivacy.v1', JSON.stringify({ windowBlocks: 100 })); });

  const scan = page.locator('section[aria-labelledby="scan-h"]');
  const row = scan.locator('.matches > li').filter({ hasText: mine.stealthAddress });
  const address = row.getByRole('paragraph').filter({ hasText: 'One-time address:' }).locator('code');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Scan and receive' }).click();
  await scan.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await scan.getByLabel('Start block').fill('0');
  await scan.getByRole('button', { name: 'Start scan' }).click();
  try {
    await expect.poll(() => windowHeld).toBe(true);
    await scan.getByRole('button', { name: 'Cancel', exact: true }).click();
  } finally {
    release();
  }
  await expect(scan.getByText(/^Cancelled\./)).toBeVisible();
  await expect(scan.getByRole('button', { name: 'Start scan' })).toBeEnabled();
  // A run cancelled during a request leaves its rows to the saved journal; the next run replays them. The export
  // below then works on that stopped session without a running scan.
  await scan.getByRole('button', { name: 'Start scan' }).click();
  await expect(address).toHaveText(mine.stealthAddress);
  await expect(scan.getByRole('button', { name: 'Start scan' })).toBeEnabled();
  const selectedAddress = await address.innerText();
  stopped = true;

  const toggle = row.getByRole('button', { name: 'Payment details', exact: true });
  await expect(toggle).toBeVisible();
  await toggle.click();
  const details = row.getByRole('region', { name: 'Payment details' });
  const submit = details.getByRole('button', { name: 'Download encrypted keypair' });
  await expect(submit).toBeDisabled();
  await details.getByRole('radio', { name: 'Use the encrypted vault in this browser' }).check();
  await details.getByLabel('Passphrase of your encrypted vault').fill(VAULT_PASS);
  await details.getByLabel('New passphrase for the export file (at least 14 characters)').fill(EXPORT_PASS);
  await details.getByLabel('Repeat the export file passphrase').fill(EXPORT_PASS);
  expect(codeReads).toHaveLength(0);
  const [download] = await Promise.all([page.waitForEvent('download'), submit.click()]);
  expect(download.suggestedFilename()).toBe('ghostpay-stealth-keypair.json');
  expect(codeReads).toHaveLength(1);
  const [account, block] = codeReads[0] ?? [];
  expect(String(account).toLowerCase()).toBe(selectedAddress.toLowerCase());
  expect(block).toBe('latest');

  const decoder = await import(new URL('../../../scripts/recovery/stealth-export-recover.mjs', import.meta.url).href) as StandaloneDecoder;
  const opened = await decoder.decryptKeypairFile(await readFile(await download.path(), 'utf8'), EXPORT_PASS, { expectedChainId: CHAIN_ID });
  try {
    expect(opened.header.scope).toBe('single');
    expect(opened.payments.length).toBe(1);
    const payment = opened.payments[0];
    if (payment === undefined) throw new Error('Missing payment in the single-keypair export');
    expect(privateKeyToAddress(toHex(payment.privateKey)).toLowerCase()).toBe(selectedAddress.toLowerCase());
  } finally {
    for (const payment of opened.payments) payment.privateKey.fill(0);
  }
});
