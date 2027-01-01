import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { acknowledgeBackupWaiver, generateKeys, ORIGIN } from './helpers';

// A crash in the middle of a write (beta tracker row 10). Unlike a reload, both cases SIGKILL the whole browser of a
// persistent profile and then start a new browser on the same profile. Production code is unchanged; a test-only init
// script holds the renderer inside the write so the kill lands before the write commits. Crashes during a sweep are
// covered by recovery-matrix/sweep.matrix.ts.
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

/** SIGKILL returns before the kernel has reaped the processes; until then they can still write into the profile. */
const processesGone = (dir: string): Promise<void> =>
  expect.poll(() => spawnSync('pgrep', ['-f', '--', processes(dir)]).status).toBe(1);

/** A crash, not a close: SIGKILL every process of this profile's browser, with no unload, flush or shutdown. */
async function crash(profile: Profile): Promise<void> {
  const killed = spawnSync('pkill', ['-KILL', '-f', '--', processes(profile.dir)]);
  expect(killed.status, 'the browser of this profile must have been running').toBe(0);
  await profile.context.close().catch(() => undefined);
  // Wait until no process of this profile remains before reusing its directory.
  await processesGone(profile.dir);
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
  await processesGone(profile.dir);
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
  // Test-only: once the app issues the vault record write, report it and hold the renderer inside that task, so the
  // IndexedDB transaction cannot commit before the kill.
  await profile.context.addInitScript(() => {
    const add = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'add')?.value as (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['add']>) => IDBRequest<IDBValidKey>;
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['add']>) {
      const request = add.apply(this, args);
      if (this.name === 'vault') {
        console.log('GP_VAULT_WRITE_ISSUED');
        const end = Date.now() + 60_000;
        while (Date.now() < end) { /* hold the transaction open */ }
      }
      return request;
    };
  });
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
