import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { parseTransaction, type Hex } from 'viem';
import { generateKeys, ORIGIN } from './helpers';
import { DESTINATION, installSweepNetwork, readSweepJournal, SWEEP_RPC } from './sweep-network';

// Beta tracker row 10 (docs/beta/CORE_BETA_COMPLETION_TRACKER.md): a crash in the middle of a write. Unlike a reload,
// every case here SIGKILLs the whole browser (browser, renderer and storage processes) of a persistent profile, then
// starts a new browser on the same profile. Production code is unchanged; a test-only init script can hold the
// renderer inside a write so the kill lands before the write commits.
test.setTimeout(240_000);
const slowExpect = expect.configure({ timeout: 45_000 });
const PASS = 'amber falcon quiet meadow river';
const VAULT_DB = 'ghostpay-encrypted-seller-vault';
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const keys = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');
const sweep = (page: Page) => page.locator('section[aria-labelledby="sw-h"]');

interface Profile { readonly dir: string; context: BrowserContext; page: Page }

async function launch(dir: string): Promise<{ context: BrowserContext; page: Page }> {
  const launchOptions = test.info().project.use.launchOptions ?? {};
  const context = await chromium.launchPersistentContext(dir, { ...launchOptions, baseURL: ORIGIN, serviceWorkers: 'block' });
  const page = context.pages()[0] ?? await context.newPage();
  return { context, page };
}

/** A crash, not a close: SIGKILL every process of this profile's browser, with no unload, flush or shutdown. */
async function crash(profile: Profile): Promise<void> {
  const killed = spawnSync('pkill', ['-KILL', '-f', '--', `user-data-dir=${profile.dir}`]);
  expect(killed.status, 'the browser of this profile must have been running').toBe(0);
  await profile.context.close().catch(() => undefined);
  // Wait until no process of this profile remains before reusing its directory.
  await expect.poll(() => spawnSync('pgrep', ['-f', '--', `user-data-dir=${profile.dir}`]).status).toBe(1);
}

async function openKeys(page: Page): Promise<void> {
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await expect(page.getByRole('heading', { name: 'Seller keys', level: 2 })).toBeVisible();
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

/** After the restart: the saved vault is offered, refuses nothing unexpected and unlocks to the same keys. */
async function expectVaultUnlocks(page: Page, meta: string): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Encrypted seller vault saved in this browser' })).toBeVisible();
  await page.getByLabel('Vault passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Unlock saved vault' }).click();
  await slowExpect(page.getByText(meta, { exact: true })).toBeVisible();
}

let profile: Profile | undefined;
test.beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-crash-'));
  profile = { dir, ...(await launch(dir)) };
});
test.afterEach(async () => {
  if (profile === undefined) return;
  spawnSync('pkill', ['-KILL', '-f', '--', `user-data-dir=${profile.dir}`]);
  await profile.context.close().catch(() => undefined);
  rmSync(profile.dir, { recursive: true, force: true });
  profile = undefined;
});

test('encrypted vault: a crash right after "saved" keeps the vault, which unlocks to the same keys', async () => {
  const p = profile!;
  await p.page.goto('/');
  const meta = await generateKeys(p.page);
  await saveVault(p.page);
  await slowExpect(savedMessage(p.page)).toBeVisible();
  await crash(p);

  Object.assign(p, await launch(p.dir));
  await p.page.goto('/');
  await openKeys(p.page);
  expect(await readVault(p.page)).not.toBeNull();
  await expectVaultUnlocks(p.page, meta);
});

test('encrypted vault: a crash inside the vault write leaves the previous state (no vault), never a corrupt one', async () => {
  const p = profile!;
  // Test-only: once the app issues the vault record write, report it and hold the renderer inside that task, so the
  // IndexedDB transaction cannot commit before the kill. Production code is untouched.
  await p.context.addInitScript(() => {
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
  await p.page.goto('/');
  await generateKeys(p.page);
  const issued = p.page.waitForEvent('console', { predicate: (m) => m.text() === 'GP_VAULT_WRITE_ISSUED', timeout: 90_000 });
  await saveVault(p.page);
  await issued;
  await crash(p);

  Object.assign(p, await launch(p.dir));
  await p.context.clearCookies();
  await p.page.goto('/');
  await openKeys(p.page);
  // Previous good state: no vault record, and the app offers a fresh start instead of an unreadable-vault error.
  expect(await readVault(p.page)).toBeNull();
  await expect(p.page.getByRole('heading', { name: 'Encrypted seller vault saved in this browser' })).toHaveCount(0);
  await expect(p.page.getByRole('button', { name: 'Generate new keys' })).toBeVisible();
  await expect(p.page.getByRole('alert')).toHaveCount(0);
  // Storage still works: the same profile saves a vault afterwards.
  const meta = await generateKeys(p.page);
  await saveVault(p.page);
  await slowExpect(savedMessage(p.page)).toBeVisible();
  expect(await readVault(p.page)).not.toBeNull();
  expect(meta).toMatch(/^st:eth:0x/);
});

test('direct sweep: a crash while the signed transaction is in flight keeps the vault; with the nonce still unused, a new sweep re-signs the same nonce', async () => {
  const p = profile!;
  const network = await installSweepNetwork(p.context, p.page, 'unknown');
  await p.context.addInitScript((rpc) => { localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } })); }, SWEEP_RPC);
  await p.page.goto('/');
  const meta = await generateKeys(p.page);
  await saveVault(p.page);
  await slowExpect(savedMessage(p.page)).toBeVisible();
  const mine = network.setPayment(meta);
  const toSweep = async (page: Page): Promise<void> => {
    await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
    await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
    const resume = page.getByRole('checkbox', { name: 'Resume from checkpoint', exact: true });
    if ((await resume.count()) > 0 && await resume.isChecked()) await resume.uncheck();
    await page.getByLabel('Start block').fill('0');
    await page.getByRole('button', { name: 'Start scan' }).click();
    await slowExpect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible();
    await page.getByRole('button', { name: 'Sweep this payment' }).click();
    await sweep(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
    await expect(sweep(page).getByText('5 USDC', { exact: true })).toBeVisible();
    await sweep(page).getByLabel(/Directly/).check();
    await sweep(page).getByLabel('Destination address (your own wallet)').fill(DESTINATION);
    await sweep(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
  };
  await toSweep(p.page);
  await sweep(p.page).getByRole('button', { name: 'Sign and broadcast directly' }).click();
  // The network received the signed bytes; the response is held, so the app is mid-handoff with its journal written.
  await slowExpect.poll(() => network.state.releaseBroadcast !== undefined).toBe(true);
  expect(network.state.handoffLocks[0]?.[0]).toMatchObject({ nonce: 0, status: 'unknown-after-handoff' });
  const first = network.state.raws[0];
  expect(first).toBeDefined();
  await crash(p);

  // Restart on the same profile. The vault survives; the tab-scoped sweep journal does not (sessionStorage).
  Object.assign(p, await launch(p.dir));
  const again = await installSweepNetwork(p.context, p.page, 'unknown');
  // The same on-chain payment as before the crash (setPayment would author a new one).
  Object.assign(again.state, { logs: network.state.logs, evidence: network.state.evidence, owner: network.state.owner, asset: network.state.asset, amount: network.state.amount });
  await p.context.addInitScript((rpc) => { localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } })); }, SWEEP_RPC);
  await p.page.goto('/');
  await openKeys(p.page);
  await expectVaultUnlocks(p.page, meta);
  expect(await readSweepJournal(p.page)).toEqual([]);
  await toSweep(p.page);
  await sweep(p.page).getByRole('button', { name: 'Sign and broadcast directly' }).click();
  await slowExpect.poll(() => again.state.raws.length).toBe(1);
  // With the node reporting the nonce unused (this mock answers eth_getTransactionCount 0; the first transaction never
  // reached a pool), the new sweep signs the same nonce, destination and value: it can only replace the first, never be
  // included next to it. A real node that already holds the first transaction reports pending nonce 1; that case is the
  // open gap recorded in the beta tracker (row 10), not covered here.
  expect(again.state.handoffLocks[0]?.[0]).toMatchObject({ nonce: 0, owner: network.state.owner });
  expect(network.state.owner.toLowerCase()).toBe(mine.stealthAddress.toLowerCase());
  const before = parseTransaction(first as Hex);
  const after = parseTransaction(again.state.raws[0] as Hex);
  expect(after.nonce).toBe(0);
  expect(after.nonce).toBe(before.nonce);
  expect(after.to?.toLowerCase()).toBe(before.to?.toLowerCase());
  expect(after.value).toBe(before.value);
  expect(after.data).toBe(before.data);
  again.state.releaseBroadcast?.();
});
