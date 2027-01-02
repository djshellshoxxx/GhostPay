import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { keccak256 } from 'viem';
import { acknowledgeBackupWaiver, generateKeys, ORIGIN } from './helpers';
import { DESTINATION, installSweepNetwork, readSweepSnapshot, SWEEP_RPC } from './sweep-network';
import { reviewSweep } from './sweep-review';

// Kill the entire browser and restart the same persistent profile. The vault cases straddle the first write.
// The signed USDC case holds the first RPC response. The local-node matrix covers later settlement and replacement.
test.setTimeout(240_000);
test.skip(({ browserName }) => browserName !== 'chromium', 'The crash and restart use a persistent Chromium profile.');
const slowExpect = expect.configure({ timeout: 45_000 });
const PASS = 'amber falcon quiet meadow river';
const VAULT_DB = 'ghostpay-encrypted-seller-vault';
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const keys = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');

interface Profile { readonly dir: string; context: BrowserContext; page: Page }

async function launch(dir: string): Promise<{ context: BrowserContext; page: Page }> {
  const launchOptions = test.info().project.use.launchOptions ?? {};
  const context = await chromium.launchPersistentContext(dir, { ...launchOptions, baseURL: ORIGIN, serviceWorkers: 'block' });
  const page = context.pages()[0] ?? await context.newPage();
  return { context, page };
}

const processes = (dir: string): string => `--user-data-dir=${dir}`;

/** A crash, not a close: SIGKILL every process of this profile's browser, with no unload, flush or shutdown. */
async function crash(profile: Profile): Promise<void> {
  const killed = spawnSync('pkill', ['-KILL', '-f', '--', processes(profile.dir)]);
  expect(killed.status, 'the browser of this profile must have been running').toBe(0);
  await profile.context.close().catch(() => undefined);
  // Wait until no process of this profile remains before reusing its directory.
  await expect.poll(() => spawnSync('pgrep', ['-f', '--', processes(profile.dir)]).status).toBe(1);
}

async function restart(profile: Profile): Promise<void> {
  Object.assign(profile, await launch(profile.dir));
  await profile.page.goto('/');
  await nav(profile.page).getByRole('button', { name: 'Seller keys' }).click();
  await expect(profile.page.getByRole('heading', { name: 'Seller keys', level: 2 })).toBeVisible();
}

/** Read-only: the stored vault record, or null when the database or record does not exist. Never creates the database. */
function readVault(page: Page): Promise<string | null> {
  return page.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(name);
      r.onupgradeneeded = () => { r.transaction?.abort(); };
      r.onsuccess = () => { resolve(r.result); };
      r.onerror = () => { reject(new Error('open failed')); };
    });
    try {
      if (!db.objectStoreNames.contains('vault')) return null;
      return await new Promise<string | null>((resolve, reject) => {
        const get = db.transaction('vault', 'readonly').objectStore('vault').getAll();
        get.onsuccess = () => { resolve(get.result.length === 0 ? null : String(get.result[0])); };
        get.onerror = () => { reject(new Error('read failed')); };
      });
    } finally { db.close(); }
  }, VAULT_DB);
}

async function saveVault(page: Page): Promise<void> {
  await keys(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS);
  await keys(page).getByLabel('Repeat vault passphrase').fill(PASS);
  await keys(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
}

const savedMessage = (page: Page) => keys(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true });
const savedHeading = (page: Page) => page.getByRole('heading', { name: 'Encrypted seller vault saved in this browser' });

let profile: Profile;
test.beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-crash-'));
  profile = { dir, ...(await launch(dir)) };
});
test.afterEach(async () => {
  spawnSync('pkill', ['-KILL', '-f', '--', processes(profile.dir)]);
  await profile.context.close().catch(() => undefined);
  rmSync(profile.dir, { recursive: true, force: true });
});

test('encrypted vault: a crash right after "saved" keeps the vault, which unlocks to the same keys', async () => {
  await profile.page.goto('/');
  const meta = await generateKeys(profile.page);
  await saveVault(profile.page);
  await slowExpect(savedMessage(profile.page)).toBeVisible();
  await crash(profile);

  await restart(profile);
  expect(await readVault(profile.page)).not.toBeNull();
  await expect(savedHeading(profile.page)).toBeVisible();
  await profile.page.getByLabel('Vault passphrase').fill(PASS);
  await profile.page.getByRole('button', { name: 'Unlock saved vault' }).click();
  await acknowledgeBackupWaiver(profile.page);
  await slowExpect(profile.page.getByText(meta, { exact: true })).toBeVisible();
});

test('encrypted vault: a crash inside the first vault write leaves no vault, never a corrupt one', async () => {
  // A timed renderer stall can expire before the driver kills Chromium. Queue a read after
  // the real add, then keep that same transaction busy until process death.
  await profile.context.addInitScript((database) => {
    const add = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'add')?.value as (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['add']>) => IDBRequest<IDBValidKey>;
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['add']>) {
      const request = add.apply(this, args);
      if (this.transaction.db.name === database && this.name === 'vault') {
        const written = this.count(args[1]);
        written.onsuccess = () => {
          if (written.result !== 1) throw new Error('The pending vault record must be visible before the crash');
          const keepOpen = (): void => {
            this.count().onsuccess = keepOpen;
          };
          keepOpen();
          console.log('GP_VAULT_WRITE_ISSUED');
        };
      }
      return request;
    };
  }, VAULT_DB);
  await profile.page.goto('/');
  await generateKeys(profile.page);
  const issued = profile.page.waitForEvent('console', { predicate: (m) => m.text() === 'GP_VAULT_WRITE_ISSUED', timeout: 90_000 });
  await saveVault(profile.page);
  await issued;
  await crash(profile);

  // The init script belonged to the killed browser, so the new one writes normally.
  await restart(profile);
  // Previous good state: no vault record, and the app offers a fresh start instead of an unreadable-vault error.
  expect(await readVault(profile.page)).toBeNull();
  await expect(savedHeading(profile.page)).toHaveCount(0);
  await expect(profile.page.getByRole('button', { name: 'Generate new keys' })).toBeVisible();
  await expect(profile.page.getByRole('alert')).toHaveCount(0);
  // Storage still works: the same profile saves a vault afterwards.
  await generateKeys(profile.page);
  await saveVault(profile.page);
  await slowExpect(savedMessage(profile.page)).toBeVisible();
  expect(await readVault(profile.page)).not.toBeNull();
});

test('a browser crash before the first USDC sweep response preserves the original unknown lock', async () => {
  const { page, context } = profile;
  const network = await installSweepNetwork(context, page, 'unknown');
  await page.addInitScript((rpc) => {
    localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
  }, SWEEP_RPC);
  await page.goto('/');
  const meta = await generateKeys(page);
  await saveVault(page);
  await slowExpect(savedMessage(page)).toBeVisible();
  const mine = network.setPayment(meta);

  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await slowExpect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
  await page.getByRole('button', { name: 'Sweep this payment' }).click();
  const sweep = page.locator('section[aria-labelledby="sw-h"]');
  await sweep.getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweep.getByText('5 USDC', { exact: true })).toBeVisible();
  await sweep.getByLabel(/Directly/).check();
  await sweep.getByLabel('Destination address (your own wallet)').fill(DESTINATION);
  await sweep.getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
  const { sign } = await reviewSweep(sweep, { asset: 'USDC', balance: network.state.amount, destination: DESTINATION });
  expect(await readSweepSnapshot(page)).toEqual([]);
  await sign.click();
  // The helper has checked the signed transfer and captured IndexedDB before holding this response.
  await slowExpect.poll(() => network.state.releaseBroadcast !== undefined).toBe(true);
  try {
    await crash(profile);
  } finally {
    network.state.releaseBroadcast?.();
  }
  expect(network.state.raws.length).toBe(1);
  const [raw] = network.state.raws;
  if (raw === undefined) throw new Error('Missing held USDC sweep');
  const lock = { chainId: 84532, owner: mine.stealthAddress, nonce: 0, expectedHash: keccak256(raw), status: 'unknown-after-handoff' };
  expect(network.state.handoffSnapshots).toEqual([[lock]]);

  await restart(profile);
  expect(await readSweepSnapshot(profile.page)).toEqual([lock]);
  await expect(savedHeading(profile.page)).toBeVisible();
  await profile.page.getByLabel('Vault passphrase').fill(PASS);
  await profile.page.getByRole('button', { name: 'Unlock saved vault' }).click();
  await acknowledgeBackupWaiver(profile.page);
  await slowExpect(profile.page.getByText(meta, { exact: true })).toBeVisible();
  expect(await readSweepSnapshot(profile.page)).toEqual([lock]);
});
