import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { keccak256, type Hex } from 'viem';
import { acknowledgeBackupWaiver, generateKeys } from './helpers';
import { DESTINATION, expectDirectSweepRaw, installSweepNetwork, readSweepJournal, readSweepSnapshot, SWEEP_JOURNAL, SWEEP_RPC, type JournalLock } from './sweep-network';
import { reviewSweep } from './sweep-review';

// FABLE-P1 / INV-C08 integration (docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_RESOLUTION.md, "Integration tests"):
// one browser context, two pages, the real built app with real IndexedDB, Web Locks, vault KDF and signing. Only the RPC
// is authored (sweep-network.ts). Page B sees a stale localStorage mirror (negative control), so only the authoritative
// IndexedDB snapshot taken under the Web Lock can stop it. Which check refused is never decided from UI text:
// `sweep.pendingBlocksSigning` and `error.sweepState.pending` render the same string.
test.setTimeout(360_000);
const slowExpect = expect.configure({ timeout: 120_000 });
const PASS = 'violet comet maple lantern harbor';
/** Distinct second destination so a buggy second admission produces distinct signed bytes (RFC 6979 is deterministic). */
const DESTINATION_B = '0x7777777777777777777777777777777777777777';
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const keys = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');
const sweep = (page: Page) => page.locator('section[aria-labelledby="sw-h"]');
const sign = (page: Page) => sweep(page).getByRole('button', { name: 'Sign and broadcast directly' });
const working = (page: Page) => sweep(page).getByRole('status').filter({ hasText: 'Working…' });
const pendingAttempt = (page: Page) => sweep(page).getByRole('note').filter({
  has: page.getByRole('button', { name: 'Check status', exact: true }),
});

/**
 * Page B's stale view of the sweep mirror: `getItem` returns this page's own last write, else the value first read at
 * document start; writes still reach the real storage; `storage` events for the key (or `clear`) are dropped.
 */
function staleMirror(key: string): void {
  /* eslint-disable @typescript-eslint/unbound-method -- re-bound with call() below */
  const realGet = Storage.prototype.getItem;
  const realSet = Storage.prototype.setItem;
  const realRemove = Storage.prototype.removeItem;
  const realClear = Storage.prototype.clear;
  /* eslint-enable @typescript-eslint/unbound-method */
  const first = realGet.call(window.localStorage, key);
  let own: { value: string | null } | undefined;
  Storage.prototype.getItem = function getItem(this: Storage, k: string): string | null {
    if (this === window.localStorage && k === key) return own === undefined ? first : own.value;
    return realGet.call(this, k);
  };
  Storage.prototype.setItem = function setItem(this: Storage, k: string, v: string): void {
    realSet.call(this, k, v);
    if (this === window.localStorage && k === key) own = { value: String(v) };
  };
  Storage.prototype.removeItem = function removeItem(this: Storage, k: string): void {
    realRemove.call(this, k);
    if (this === window.localStorage && k === key) own = { value: null };
  };
  Storage.prototype.clear = function clear(this: Storage): void {
    realClear.call(this);
    if (this === window.localStorage) own = { value: null };
  };
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) event.stopImmediatePropagation();
  }, true);
}

async function useSweepRpc(context: BrowserContext): Promise<void> {
  await context.addInitScript((rpc) => {
    localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
  }, SWEEP_RPC);
}

/** Page A: generate seller keys and save the encrypted vault (real production KDF). */
async function createVault(page: Page): Promise<string> {
  await page.goto('/');
  const meta = await generateKeys(page);
  await keys(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS);
  await keys(page).getByLabel('Repeat vault passphrase').fill(PASS);
  await keys(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
  await slowExpect(keys(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true })).toBeVisible();
  return meta;
}

/** Page B: unlock the vault page A saved. */
async function unlockVault(page: Page, meta: string): Promise<void> {
  await nav(page).getByRole('button', { name: 'Seller keys' }).click();
  await keys(page).getByLabel('Vault passphrase', { exact: true }).fill(PASS);
  await keys(page).getByRole('button', { name: 'Unlock saved vault' }).click();
  await acknowledgeBackupWaiver(page);
  await slowExpect(keys(page).locator('code', { hasText: meta })).toBeVisible();
}

/** Explicit scan from block 0 (ignoring any saved checkpoint), select the payment to `owner`, read balance, direct mode. */
async function scanAndSelect(page: Page, owner: string, payments: number): Promise<void> {
  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  const resume = page.getByRole('checkbox', { name: 'Resume from checkpoint', exact: true });
  if (await resume.count() > 0 && await resume.isChecked()) await resume.uncheck();
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await slowExpect(page.getByText(new RegExp(`Finished\\. ${payments} announcements checked, ${payments} payments found\\.`))).toBeVisible();
  const match = page.locator('section[aria-labelledby="scan-h"] .matches > li').filter({
    has: page.getByRole('paragraph').filter({ hasText: 'One-time address:' }).locator('code', { hasText: owner }),
  });
  await expect(match).toHaveCount(1);
  await match.getByRole('button', { name: 'Sweep this payment' }).click();
  await sweep(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweep(page).getByText('5 USDC', { exact: true })).toBeVisible();
  await sweep(page).getByLabel(/Directly/).check();
}

async function arm(page: Page, destination = DESTINATION): Promise<void> {
  await sweep(page).getByLabel('Destination address (your own wallet)').fill(destination);
  await sweep(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
}

const lock = (owner: string, raw: Hex, status: string): JournalLock => ({ chainId: 84532, owner, nonce: 0, expectedHash: keccak256(raw), status });
const byOwner = (a: JournalLock, b: JournalLock): number => a.owner.localeCompare(b.owner);

test('two pages, one stealth address, stale mirror in page B: one admission, one raw, lock survives page A close and B reload', async ({ context, page }) => {
  const pageA = page;
  const pageB = await context.newPage();
  const handoffs: { raw: Hex; snapshot: JournalLock[] }[] = [];
  const network = await installSweepNetwork(context, pageA, 'success', {
    hold: 'first',
    // Read through page B, which stays open for the whole test; the snapshot is per origin, not per page.
    onHandoff: async (raw) => { handoffs.push({ raw, snapshot: await readSweepSnapshot(pageB) }); },
  });
  await useSweepRpc(context);
  await pageB.addInitScript(staleMirror, SWEEP_JOURNAL);

  const meta = await createVault(pageA);
  const mine = network.setPayment(meta);
  const payment = network.state.payments[0];
  if (payment === undefined) throw new Error('payment fixture missing');
  await pageB.goto('/');
  await unlockVault(pageB, meta);
  await scanAndSelect(pageA, mine.stealthAddress, 1);
  await scanAndSelect(pageB, mine.stealthAddress, 1);
  await arm(pageA, DESTINATION);
  await arm(pageB, DESTINATION_B);
  // Both tabs have a complete review before either attempts to sign.
  await reviewSweep(sweep(pageA), { asset: 'USDC', balance: payment.amount, destination: DESTINATION });
  await reviewSweep(sweep(pageB), { asset: 'USDC', balance: payment.amount, destination: DESTINATION_B });
  expect(network.state.raws).toHaveLength(0);
  await expect(sign(pageA)).toBeEnabled();
  await expect(sign(pageB)).toBeEnabled();

  // Page A signs; its raw broadcast is held at the route.
  await sign(pageA).click();
  await slowExpect.poll(() => handoffs.length).toBe(1);
  await slowExpect.poll(() => network.state.releaseBroadcast !== undefined).toBe(true);
  const rawA = network.state.raws[0];
  if (rawA === undefined) throw new Error('Expected page A raw transaction');
  await expectDirectSweepRaw(rawA, payment);
  const lockA = lock(mine.stealthAddress, rawA, 'unknown-after-handoff');
  // The negative control is live: the real mirror holds A's lock, page B's view of it does not.
  expect(await readSweepJournal(pageA)).toEqual([lockA]);
  expect(await readSweepJournal(pageB)).toEqual([]);
  await expect(working(pageA)).toBeVisible();

  // Page B signs the same payment while A's broadcast is still held.
  await expect(sign(pageB)).toBeEnabled();
  await sign(pageB).click();
  const distinct = () => new Set(network.state.raws).size;
  // Settled: either B broadcast its own raw (the pre-fix defect) or B's action ended showing a pending lock.
  await slowExpect.poll(async () => distinct() >= 2 || (await working(pageB).count() === 0 && await pendingAttempt(pageB).count() >= 1)).toBe(true);
  expect(distinct()).toBe(1);
  // SI-P1-c: the authoritative snapshot already held A's lock when page A's signed bytes reached the network.
  expect(handoffs[0]?.snapshot).toEqual([lockA]);
  expect(network.state.raws.every((raw) => raw === rawA)).toBe(true);
  expect(handoffs).toHaveLength(network.state.raws.length);
  expect(await readSweepSnapshot(pageB)).toEqual([lockA]);
  await expect(pendingAttempt(pageB).locator('code')).toHaveText(keccak256(rawA));
  await expect(sign(pageB)).toBeDisabled();

  // Page A goes away with its broadcast outcome unknown to it; then the held response is released.
  const release = network.state.releaseBroadcast;
  if (release === undefined) throw new Error('Raw broadcast hold was not ready');
  await pageA.close();
  release();
  expect(await readSweepSnapshot(pageB)).toEqual([lockA]);

  // Page B reloads: the lock is still shown and still blocks signing.
  await pageB.reload();
  await unlockVault(pageB, meta);
  await scanAndSelect(pageB, mine.stealthAddress, 1);
  await expect(pendingAttempt(pageB)).toHaveCount(1);
  await expect(pendingAttempt(pageB).locator('code')).toHaveText(keccak256(rawA));
  await arm(pageB);
  await expect(sweep(pageB).getByRole('button', { name: 'Review direct sweep' })).toBeDisabled();
  await expect(sign(pageB)).toBeDisabled();
  await sign(pageB).dispatchEvent('click');
  expect(distinct()).toBe(1);
  const after = await readSweepSnapshot(pageB);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ chainId: 84532, owner: mine.stealthAddress, nonce: 0, expectedHash: keccak256(rawA) });
  expect(network.state.unexpected).toEqual([]);
});

test('two pages, two stealth addresses, stale mirror in page B: both sweeps sent and both locks kept', async ({ context, page }) => {
  const pageA = page;
  const pageB = await context.newPage();
  const handoffs: { raw: Hex; snapshot: JournalLock[] }[] = [];
  const network = await installSweepNetwork(context, pageA, 'success', {
    hold: 'none',
    onHandoff: async (raw) => { handoffs.push({ raw, snapshot: await readSweepSnapshot(pageB) }); },
  });
  await useSweepRpc(context);
  await pageB.addInitScript(staleMirror, SWEEP_JOURNAL);

  const meta = await createVault(pageA);
  const [first, second] = network.setPayments(meta, 2);
  const [paymentA, paymentB] = network.state.payments;
  if (first === undefined || second === undefined || paymentA === undefined || paymentB === undefined) throw new Error('payment fixtures missing');
  expect(first.stealthAddress.toLowerCase()).not.toBe(second.stealthAddress.toLowerCase());
  await pageB.goto('/');
  await unlockVault(pageB, meta);
  await scanAndSelect(pageA, first.stealthAddress, 2);
  await scanAndSelect(pageB, second.stealthAddress, 2);
  await arm(pageA);
  await arm(pageB);
  await reviewSweep(sweep(pageA), { asset: 'USDC', balance: paymentA.amount, destination: DESTINATION });
  await reviewSweep(sweep(pageB), { asset: 'USDC', balance: paymentB.amount, destination: DESTINATION });
  expect(network.state.raws).toHaveLength(0);
  await expect(sign(pageA)).toBeEnabled();
  await expect(sign(pageB)).toBeEnabled();

  await sign(pageA).click();
  await slowExpect(pendingAttempt(pageA)).toHaveCount(1);
  await slowExpect(working(pageA)).toHaveCount(0);
  const rawA = network.state.raws[0];
  if (rawA === undefined) throw new Error('Expected page A raw transaction');
  await expectDirectSweepRaw(rawA, paymentA);
  await expect(pendingAttempt(pageA).locator('code')).toHaveText(keccak256(rawA));
  // Page B's stale view still lacks A's lock.
  expect(await readSweepJournal(pageB)).toEqual([]);

  await expect(sign(pageB)).toBeEnabled();
  await sign(pageB).click();
  await slowExpect.poll(() => new Set(network.state.raws).size).toBe(2);
  await slowExpect(pendingAttempt(pageB)).toHaveCount(1);
  await slowExpect(working(pageB)).toHaveCount(0);
  const rawB = network.state.raws.find((raw) => raw !== rawA);
  if (rawB === undefined) throw new Error('Expected page B raw transaction');
  await expectDirectSweepRaw(rawB, paymentB);
  await expect(pendingAttempt(pageB).locator('code')).toHaveText(keccak256(rawB));
  // B's admission was a read-modify-write of the authority: A's lock was kept despite B's stale mirror (SI-P1-b).
  await slowExpect.poll(async () => [...await readSweepJournal(pageA)].sort(byOwner)).toEqual(
    [lock(first.stealthAddress, rawA, 'submitted'), lock(second.stealthAddress, rawB, 'submitted')].sort(byOwner),
  );
  expect(handoffs[0]?.snapshot).toEqual([lock(first.stealthAddress, rawA, 'unknown-after-handoff')]);
  const atB = handoffs.find((h) => h.raw === rawB)?.snapshot ?? [];
  expect([...atB].sort(byOwner)).toEqual([lock(first.stealthAddress, rawA, 'submitted'), lock(second.stealthAddress, rawB, 'unknown-after-handoff')].sort(byOwner));
  await slowExpect.poll(async () => [...await readSweepSnapshot(pageB)].sort(byOwner)).toEqual(
    [lock(first.stealthAddress, rawA, 'submitted'), lock(second.stealthAddress, rawB, 'submitted')].sort(byOwner),
  );
  expect(new Set(network.state.raws).size).toBe(2);
  expect(network.state.unexpected).toEqual([]);
});
