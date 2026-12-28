import { expect, test } from '@playwright/test';
import { configureRpc, mockNetwork, RPC } from './flowMocks';
import { generateKeys, ORIGIN } from './helpers';

for (const { key, saved, typo } of [
  { key: 'ghostpay.scanPrivacy.v1', saved: { transport: 'direct', requireProxyy: true }, typo: 'requireProxyy' },
  { key: 'ghostpay.scanLanes.v1', saved: { matchCover: true, privacySetTransferss: true }, typo: 'privacySetTransferss' },
]) {
  test(`unknown saved ${typo} blocks Scan until the user reviews and saves Settings`, async ({ page, context }) => {
    await mockNetwork(context, {});
    const origins: string[] = [];
    await context.routeWebSocket('**/*', (socket) => {
      origins.push(new URL(socket.url()).origin);
      return socket.close();
    });
    context.on('request', (request) => {
      const url = new URL(request.url());
      if (url.protocol.startsWith('http') && url.origin !== ORIGIN) origins.push(url.origin);
    });
    await configureRpc(page);
    await page.addInitScript(({ key, saved }) => localStorage.setItem(key, JSON.stringify(saved)), { key, saved });
    await page.goto('/');
    await generateKeys(page);

    const scan = page.locator('section[aria-labelledby="scan-h"]');
    const contacts = scan.locator('[data-scan-contacts="list"]');
    const start = scan.getByRole('button', { name: 'Start scan', exact: true });
    const openScan = async (): Promise<void> => {
      await page.locator('nav button[data-view="scan"]').click();
      await scan.getByLabel('Chain', { exact: true }).selectOption('84532');
      await scan.getByLabel('Start block', { exact: true }).fill('0');
      await expect(start).toBeEnabled();
    };
    await openScan();
    await expect(contacts).toHaveCount(0);
    await expect(start).not.toHaveAttribute('aria-describedby', /scan-contact/);
    await start.click();
    await expect(scan.getByRole('alert')).toContainText('Scan blocked: the scan privacy settings saved in this browser could not be read exactly as saved');
    expect(origins).toEqual([]);

    await page.locator('nav button[data-view="settings"]').click();
    const settings = page.getByRole('group', { name: 'Scan privacy', exact: true });
    await expect(settings).toContainText('could not be read exactly as saved');
    if (key === 'ghostpay.scanPrivacy.v1') {
      // Keep the private-path requirement on. This tests the preference only, with no live Tor connection.
      await expect(settings.getByLabel('Require the private path')).toBeChecked();
      await settings.getByLabel('Scan transport').selectOption('tor-browser');
    } else {
      await expect(settings.getByLabel('Blur which payments matched')).toBeChecked();
      await expect(settings.getByLabel('Estimate same-token transfers')).not.toBeChecked();
    }
    await settings.getByRole('button', { name: 'Save scan privacy', exact: true }).click();
    await expect(settings).toContainText('Scan privacy settings saved. They apply to the next scan.');
    const stored = await page.evaluate((key) => localStorage.getItem(key), key);
    const reviewed: unknown = JSON.parse(stored ?? 'null');
    expect(reviewed).not.toHaveProperty(typo);
    expect(reviewed).toMatchObject(key === 'ghostpay.scanPrivacy.v1'
      ? { transport: 'tor-browser', requireProxy: true }
      : { matchCover: true, privacySetTransfers: false });

    await openScan();
    await expect(contacts.getByRole('listitem')).toHaveText([`Scan RPC: ${RPC}`]);
    await expect(start).toHaveAccessibleDescription(`RPC privacy Scan RPC: ${RPC}`);
    expect(origins).toEqual([]);
    await start.click();
    await expect(scan.getByRole('note').filter({ hasText: 'Finished. 0 announcements checked, 0 payments found.' })).toBeVisible();
    expect([...new Set(origins)]).toEqual([RPC]);
  });
}
