import { expect, test } from '@playwright/test';
import { FAKE_ANNOUNCER, FAKE_ROUTER } from '../src/test/fakeManifest';
import { makeLog } from '../src/test/announcements';
import { configureRpc, mockNetwork, stageVerifiedErc20Payment, type MockNetworkState } from './flowMocks';
import { generateKeys, ORIGIN } from './helpers';

test('C08: blocks duplicate-key scanLanes tamper, sweeps legacy slots on recovery, and finds wrong-view-tag payment via Deep scan', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const state: MockNetworkState = {};
  const net = await mockNetwork(context, state);

  const offOrigin: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith('http') && ![ORIGIN, 'https://rpc.e2e.test'].includes(url.origin)) {
      offOrigin.push(url.href);
    }
  });

  await configureRpc(page);
  // Seed legacy v1/v2 checkpoint slots (swept automatically when the store initializes on boot) and
  // hostile duplicate-key scanLanes JSON attempting to silently downgrade matchCover from true -> false.
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'ghostpay.scanLanes.v1',
      '{"floodPerBlock":32,"spamScoring":true,"privacySetTransfers":false,"matchCover":true,"matchCover":false}',
    );
    window.localStorage.setItem('ghostpay.scan.checkpoint.v1.84532', '{"nextBlock":"499"}');
    window.localStorage.setItem('ghostpay.scan.checkpoint.v2.84532.deadbeef', '{"nextBlock":"499"}');
  });
  await page.goto('/');
  const meta = await generateKeys(page);
  stageVerifiedErc20Payment(state, meta, 120);

  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Scan' }).click();
  const scan = page.locator('section[aria-labelledby="scan-h"]');
  await scan.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await scan.getByLabel('Start block', { exact: true }).fill('0');
  const requestsBeforeBlockedScan = net.requests.length;
  await scan.getByRole('button', { name: 'Start scan', exact: true }).click();

  // Fail closed: scan blocked with explicit alert and ZERO RPC traffic sent!
  await expect(scan.getByRole('alert')).toContainText('could not be read exactly as saved');
  expect(net.requests.length).toBe(requestsBeforeBlockedScan);

  // Recover explicitly in Settings and save scan preferences cleanly.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Save scan privacy', exact: true }).click();
  await expect(page.getByText('Scan privacy settings saved. They apply to the next scan.', { exact: true })).toBeVisible();

  // Ordinary scan now succeeds, sweeps legacy v1/v2 slots, finds 1 payment, and stores private HKDF v4 slot.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Scan' }).click();
  await scan.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await scan.getByLabel('Start block', { exact: true }).fill('0');
  await scan.getByRole('button', { name: 'Start scan', exact: true }).click();

  await expect(scan.getByRole('note').filter({ hasText: 'Finished. 1 announcements checked, 1 payments found.' })).toBeVisible();

  const keysAfterScan = await page.evaluate(() => Object.keys(window.localStorage));
  expect(keysAfterScan.some((k) => k.startsWith('ghostpay.scan.checkpoint.v1.'))).toBe(false);
  expect(keysAfterScan.some((k) => k.startsWith('ghostpay.scan.checkpoint.v2.'))).toBe(false);
  const v4Slots = keysAfterScan.filter((k) => /^ghostpay\.scan\.checkpoint\.v4\.[0-9a-f]{64}$/.test(k));
  expect(v4Slots).toHaveLength(1);
  expect(v4Slots[0]).not.toContain('84532');
  expect(v4Slots[0]!.toLowerCase()).not.toContain(meta.toLowerCase().slice(7, 30));

  // Add a wrong-view-tag router payment in block 130, clear checkpoint, verify ordinary scan misses it while Deep scan discovers it.
  const wrongTagLog = makeLog({
    announcer: FAKE_ANNOUNCER,
    metaAddress: meta,
    block: 130,
    index: 2,
    caller: FAKE_ROUTER,
    wrongTag: true,
  });
  state.logs!.push(wrongTagLog.log);

  await scan.getByRole('button', { name: 'Clear checkpoint', exact: true }).click();
  await scan.getByLabel('Start block', { exact: true }).fill('125');
  await scan.getByRole('button', { name: 'Start scan', exact: true }).click();
  await expect(scan.getByRole('note').filter({ hasText: 'Finished. 1 announcements checked, 0 payments found.' })).toBeVisible();

  await scan.getByRole('button', { name: 'Clear checkpoint', exact: true }).click();
  await scan.getByLabel('Deep scan (also check wrong view tags)', { exact: true }).check();
  await scan.getByLabel('Start block', { exact: true }).fill('125');
  await scan.getByRole('button', { name: 'Start scan', exact: true }).click();
  await expect(scan.getByRole('note').filter({ hasText: 'Finished. 1 announcements checked, 1 payments found.' })).toBeVisible();
  expect(offOrigin).toEqual([]);
});
