import { expect, test, type Page } from '@playwright/test';
import { generateKeys } from './helpers';

const INITIAL_TIME = new Date('2026-11-19T00:00:00Z');
const PASS = 'river copper maple starlight';
const PASS_SOLE = 'violet cedar orbit meadow lantern';

const navigation = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const seller = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');

async function importKnownKeys(page: Page): Promise<string> {
  await navigation(page).getByRole('button', { name: 'Seller keys', exact: true }).click();
  await page.getByText('Import existing keys (hex)', { exact: true }).click();
  // Public deterministic TEST-ONLY scalars, matching idle-session.spec.ts; never hold funds.
  await seller(page).getByLabel('Spending private key (64 hex characters)').fill('11'.repeat(32));
  await seller(page).getByLabel('Viewing private key (64 hex characters)').fill('22'.repeat(32));
  await seller(page).getByLabel('Invoice-signing private key (optional)', { exact: true }).fill('33'.repeat(32));
  await seller(page).getByRole('button', { name: 'Load keys', exact: true }).click();
  const meta = seller(page).locator('code', { hasText: /^st:eth:0x/ });
  await expect(meta).toBeVisible();
  return (await meta.textContent()) ?? '';
}

test.describe('C03 encrypted vaults, local state, and session locking', () => {
  test('encrypted seller vault survives reload and repeated wrong passphrases without data loss', async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto('/');
    const metaAddress = await generateKeys(page);

    await seller(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS);
    await seller(page).getByLabel('Repeat vault passphrase').fill(PASS);
    await seller(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
    await expect(
      seller(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true }),
    ).toBeVisible({ timeout: 45_000 });

    await seller(page).getByRole('button', { name: 'Wipe keys from memory', exact: true }).click();
    await expect(seller(page).getByRole('button', { name: 'Generate new keys' })).toBeVisible();

    await page.reload();
    await navigation(page).getByRole('button', { name: 'Seller keys', exact: true }).click();
    await expect(seller(page).getByRole('heading', { name: 'Encrypted seller vault saved in this browser' })).toBeVisible();

    for (const wrong of ['wrong pass phrase one', 'wrong pass phrase two']) {
      await seller(page).getByLabel('Vault passphrase', { exact: true }).fill(wrong);
      await seller(page).getByRole('button', { name: 'Unlock saved vault' }).click();
      await expect(page.getByRole('alert')).toBeVisible({ timeout: 45_000 });
      await expect(seller(page).locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);
    }

    await seller(page).getByLabel('Vault passphrase', { exact: true }).fill(PASS);
    await seller(page).getByRole('button', { name: 'Unlock saved vault' }).click();
    await expect(seller(page).getByText(metaAddress, { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(seller(page).getByLabel('Vault passphrase', { exact: true })).toHaveValue('');
  });

  test('cross-tab isolation keeps unlocked keys tab-local while preserving shared encrypted vault across Tab 1 wipe', async ({
    context,
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/');
    const metaAddress = await generateKeys(page);
    await seller(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS);
    await seller(page).getByLabel('Repeat vault passphrase').fill(PASS);
    await seller(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
    await expect(
      seller(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true }),
    ).toBeVisible({ timeout: 45_000 });

    const tab2 = await context.newPage();
    try {
      await tab2.goto('/');
      await navigation(tab2).getByRole('button', { name: 'Seller keys', exact: true }).click();
      await expect(tab2.getByRole('heading', { name: 'Encrypted seller vault saved in this browser' })).toBeVisible();
      await expect(seller(tab2).locator('code', { hasText: /^st:eth:0x/ })).toHaveCount(0);

      await seller(page).getByRole('button', { name: 'Wipe keys from memory', exact: true }).click();
      await expect(seller(page).getByRole('button', { name: 'Generate new keys' })).toBeVisible();

      await seller(tab2).getByLabel('Vault passphrase', { exact: true }).fill(PASS);
      await seller(tab2).getByRole('button', { name: 'Unlock saved vault' }).click();
      await expect(seller(tab2).getByText(metaAddress, { exact: true })).toBeVisible({ timeout: 45_000 });
    } finally {
      await tab2.close();
    }
  });

  test('real Chromium storage, MessageChannel, and IndexedDB persist zero plaintext secrets and zero unexpected egress', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const observedUrls: string[] = [];
    page.on('request', (req) => {
      observedUrls.push(req.url());
    });

    await page.goto('/');
    const origin = new URL(page.url()).origin;
    await importKnownKeys(page);

    await seller(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS);
    await seller(page).getByLabel('Repeat vault passphrase').fill(PASS);
    await seller(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
    await expect(
      seller(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true }),
    ).toBeVisible({ timeout: 45_000 });

    const storageDump = await page.evaluate(async () => {
      const texts: string[] = [];
      for (const store of [window.localStorage, window.sessionStorage]) {
        for (let i = 0; i < store.length; i += 1) {
          const k = store.key(i);
          if (k !== null) texts.push(`${k}=${store.getItem(k) ?? ''}`);
        }
      }
      const dbs = await indexedDB.databases();
      for (const info of dbs) {
        if (!info.name) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open(info.name!);
          req.onsuccess = () => { resolve(req.result); };
          req.onerror = () => { reject(new Error('idb open failed')); };
        });
        const storeNames = Array.from(db.objectStoreNames);
        if (storeNames.length > 0) {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(storeNames, 'readonly');
            for (const name of storeNames) {
              const allReq = tx.objectStore(name).getAll();
              allReq.onsuccess = () => {
                texts.push(`${info.name}:${name}=${JSON.stringify(allReq.result)}`);
              };
            }
            tx.oncomplete = () => { resolve(); };
            tx.onerror = () => { reject(new Error('idb read failed')); };
          });
        }
        db.close();
      }
      return texts.join('\n');
    });

    for (const secretHex of ['11'.repeat(32), '22'.repeat(32), '33'.repeat(32), PASS]) {
      expect(storageDump.toLowerCase()).not.toContain(secretHex);
    }

    // Verify WeakMap-backed frozen carrier behavior in real Blink structuredClone, MessageChannel, and IndexedDB put.
    const blinkResult = await page.evaluate(async () => {
      const secretState = new WeakMap<object, Uint8Array>();
      class BoxProbe {
        public constructor(bytes: Uint8Array) {
          secretState.set(this, bytes);
          Object.freeze(this);
        }
        public toJSON(): never {
          throw new Error('SERIALIZE');
        }
      }
      const box = new BoxProbe(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
      const clonedKeys = Object.keys(structuredClone(box));
      const channelKeys = await new Promise<string[]>((resolve) => {
        const ch = new MessageChannel();
        ch.port2.onmessage = (ev) => {
          ch.port1.close();
          ch.port2.close();
          resolve(Object.keys(ev.data as Record<string, unknown>));
        };
        ch.port1.postMessage(box);
      });
      const dbName = 'c03-blink-box-probe';
      const idbStoredKeys = await new Promise<string[]>((resolve, reject) => {
        const openReq = indexedDB.open(dbName, 1);
        openReq.onupgradeneeded = () => {
          openReq.result.createObjectStore('probe');
        };
        openReq.onsuccess = () => {
          const db = openReq.result;
          const tx = db.transaction('probe', 'readwrite');
          tx.objectStore('probe').put(box, 'k');
          const readReq = tx.objectStore('probe').get('k');
          tx.oncomplete = () => {
            const keys = Object.keys((readReq.result ?? {}) as Record<string, unknown>);
            db.close();
            indexedDB.deleteDatabase(dbName);
            resolve(keys);
          };
          tx.onerror = () => {
            db.close();
            reject(new Error('probe put failed'));
          };
        };
        openReq.onerror = () => { reject(new Error('probe open failed')); };
      });
      return { clonedKeys, channelKeys, idbStoredKeys };
    });

    expect(blinkResult).toEqual({ clonedKeys: [], channelKeys: [], idbStoredKeys: [] });

    for (const url of observedUrls) {
      const allowed =
        url.startsWith('data:') ||
        url.startsWith('blob:') ||
        url.startsWith('about:') ||
        new URL(url).origin === origin;
      expect(allowed, `unexpected request: ${url}`).toBe(true);
    }
  });

  test('idle lock preserves sole-copy seller keys for encrypted vault backup without silently unlocking signing', async ({
    context,
    page,
  }) => {
    test.setTimeout(120_000);
    await context.addInitScript(() => {
      localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ lockTimeoutMin: 1 }));
    });
    await page.clock.install({ time: INITIAL_TIME });

    await page.goto('/');
    const metaAddress = await generateKeys(page);
    const now = await page.evaluate(() => Date.now());
    await page.clock.setSystemTime(now + 61_000);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await expect(page.getByText('Session locked after inactivity')).toBeVisible();
    await expect(navigation(page).getByRole('button', { name: 'Create invoice', exact: true })).toBeDisabled();

    await seller(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS_SOLE);
    await seller(page).getByLabel('Repeat vault passphrase').fill(PASS_SOLE);
    await seller(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
    await expect(
      seller(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true }),
    ).toBeVisible({ timeout: 45_000 });
    await expect(navigation(page).getByRole('button', { name: 'Create invoice', exact: true })).toBeDisabled();

    await seller(page).getByRole('button', { name: 'Wipe keys from memory', exact: true }).click();
    await seller(page).getByLabel('Vault passphrase', { exact: true }).fill(PASS_SOLE);
    await seller(page).getByRole('button', { name: 'Unlock saved vault' }).click();
    await expect(seller(page).getByText(metaAddress, { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(navigation(page).getByRole('button', { name: 'Create invoice', exact: true })).toBeEnabled();
  });
});
