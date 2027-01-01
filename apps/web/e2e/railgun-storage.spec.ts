import type { Page } from '@playwright/test';
import { CONFIRMED, expect, test, type App, type Person, type Site } from './railgun/app';
import { APP_DB, dumpApp, tryWrite } from './railgun/storage';

// The storage rows that need a browser: the Web Lock, the real quota, and a real transaction that aborts.
// src/features/railgun/storage/*.test.ts cover the same rows with a memory database.

/** A wallet with 9.975 tokens in the pool, at the review of a withdrawal. */
async function atReview(site: Site, exit: string, payer?: Person): Promise<App> {
  const app = await (payer ?? await site.person('payer')).open();
  await app.create();
  await app.connect();
  await app.deposit('10');
  await app.expectBalance('9.975');
  await app.compose('withdrawal', '2', exit);
  return app;
}
/** The write of the authorization failed: the wallet got nothing, the page says why, and nothing can be paid until a reload. */
async function expectStopped(app: App, why: 'vault.writeFailed' | 'vault.quota'): Promise<void> {
  await app.at('withdrawal');
  await expect(app.view.getByRole('alert')).toContainText(app.x(why));
  await expect(app.disclosure).toHaveCount(0);
  await app.button(app.x('back')).click();
  await app.at('wallet');
  await app.expectBlocked('block.storageReadOnly');
  await expect(app.spendable, 'the balance stays readable').toHaveText(`9.975 ${app.chain.symbol}`);
  expect(app.person.wallet.asked, 'the approval and the deposit only').toHaveLength(2);
}
/** After a reload the wallet opens with its balance, and the withdrawal works. */
async function expectWorksAgain(app: App, exit: `0x${string}`): Promise<void> {
  await app.reload();
  await app.unlock();
  await app.at('wallet');
  await app.expectBalance('9.975');
  await app.connect();
  await app.compose('withdrawal', '2', exit);
  await app.authorize();
  await app.handOff();
  await app.expectResult(CONFIRMED);
  await app.toWallet();
  await app.expectBalance('7.975');
  expect(await app.chain.tokensOf(exit)).toBe(app.chain.units('1.995'));
}

test('RT-S07: a second tab does not open the wallet while the first one has it', async ({ site }) => {
  const user = await site.person('user', '0');
  const first = await user.open();
  await first.create();
  const second = await user.open();
  await second.at('elsewhere');
  await expect(second.view.getByLabel(second.x('pass.label'), { exact: true })).toHaveCount(0);
  expect(await second.holds(user.address)).toBe(false);
  await second.button(second.x('again')).click();
  await second.at('elsewhere');
  await expect(first.view.getByText(user.address, { exact: true }), 'the first tab goes on').toBeVisible();

  await first.page.close();
  await second.button(second.x('again')).click();
  await second.at('locked');
  await second.unlock();
  await second.at('wallet');
  await expect(second.view.getByText(user.address, { exact: true })).toBeVisible();
});

test('RT-S08: a transaction that aborts between two writes leaves the old state, and nothing reaches the wallet', async ({ site }) => {
  const exit = (await site.chain.account()).address;
  const app = await atReview(site, exit);
  const before = await dumpApp(app.page);
  // The next transaction of the app database ends after its first row was written and before the others are.
  await app.page.evaluate((name) => {
    const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'put')?.value as IDBObjectStore['put'];
    const seen = { rows: 0 };
    Object.assign(window, { __aborted: seen });
    let one: IDBTransaction | null = null;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const { transaction: tx } = this;
      const request = put.call(this, value, key);
      if (tx.db.name === name && (one === null || one === tx)) {
        seen.rows += 1;
        if (one === null) request.addEventListener('success', () => { tx.abort(); });
        one = tx;
      }
      return request;
    };
  }, APP_DB);
  await app.authorize();
  await expectStopped(app, 'vault.writeFailed');
  expect(await app.page.evaluate(() => (window as unknown as { __aborted: { rows: number } }).__aborted.rows), 'the transaction had more than one row').toBeGreaterThan(1);
  expect(await dumpApp(app.page) === before, 'every row and the anchor are as before').toBe(true);
  await expectWorksAgain(app, exit);
});

test('RT-S09: with no space left the wallet stays readable, and nothing reaches the public wallet', async ({ site }) => {
  const exit = (await site.chain.account()).address;
  const app = await atReview(site, exit);
  const before = await dumpApp(app.page);
  const devtools = await app.person.context.newCDPSession(app.page);
  await devtools.send('Storage.overrideQuotaForOrigin', { origin: site.url, quotaSize: 1 });
  // Chromium remembers for some seconds how much space was free. So wait until it refuses a write of another database.
  await expect.poll(() => tryWrite(app.page), { timeout: 90_000, intervals: [2_000] }).toBe('QuotaExceededError');
  await app.authorize();
  await expectStopped(app, 'vault.quota');
  expect(await dumpApp(app.page) === before, 'every row and the anchor are as before').toBe(true);
  expect((await app.backup()).length, 'a backup file can still be saved').toBeGreaterThan(500);

  await devtools.send('Storage.overrideQuotaForOrigin', { origin: site.url });
  await expect.poll(() => tryWrite(app.page), { timeout: 90_000 }).toBe('ok');
  await expectWorksAgain(app, exit);
});

/**
 * The page stands still at the `nth` write from now on that can change payment records: with its first row put and nothing
 * committed (`inside`), or committed and before any code after it runs, so before the anchor moves too (`after`).
 */
async function standStill(page: Page, nth: number, where: 'inside' | 'after'): Promise<void> {
  await page.evaluate(([name, at, point]) => {
    let seen = 0;
    let target: IDBTransaction | null = null;
    const hold = (): void => { console.log('STANDS STILL'); for (const end = Date.now() + 120_000; Date.now() < end;) { /* killed here */ } };
    const transaction = Reflect.get<IDBDatabase, 'transaction'>(IDBDatabase.prototype, 'transaction');
    const put = Reflect.get<IDBObjectStore, 'put'>(IDBObjectStore.prototype, 'put');
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...a: Parameters<IDBDatabase['transaction']>) {
      const tx = transaction.apply(this, a);
      if (this.name === name && a[1] === 'readwrite' && [a[0]].flat().includes('journal') && ++seen === at) {
        target = tx;
        if (point === 'after') tx.addEventListener('complete', hold);
      }
      return tx;
    };
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...a: Parameters<IDBObjectStore['put']>) {
      const request = put.apply(this, a);
      if (point === 'inside' && this.transaction === target) hold();
      return request;
    };
  }, [APP_DB, nth, where] as const);
}
/** SIGKILL for every renderer of the browser once this page stands still. Nothing in the page runs after that. */
async function killAtWrite(app: App): Promise<void> {
  await app.page.waitForEvent('console', { predicate: (m) => m.text() === 'STANDS STILL', timeout: 90_000 });
  const crashed = app.page.waitForEvent('crash');
  const devtools = await app.person.context.browser()!.newBrowserCDPSession();
  const { processInfo } = await devtools.send('SystemInfo.getProcessInfo');
  for (const { id } of processInfo.filter((p) => p.type === 'renderer')) process.kill(id, 'SIGKILL');
  await Promise.all([crashed, devtools.detach()]);
  await app.page.close();
}

test('RT-S13: a page that is killed at a write of a payment opens with the old or the new state, and nothing is paid twice', async ({ site }) => {
  test.setTimeout(600_000);
  const { chain } = site;
  const user = await site.person('payer');
  let app = await user.open();
  await app.create();
  await app.connect();
  await app.deposit('10');
  let left = 9.975;
  // The first four writes come before the wallet is asked, the fifth and the sixth after it.
  for (const [nth, where, asks, stop] of [[1, 'inside', 0, null], [2, 'inside', 0, 'Cancel attempt'], [4, 'after', 0, 'Stop waiting'], [5, 'inside', 1, null], [6, 'after', 1, null]] as const) {
    const exit = (await chain.account()).address;
    const before = user.wallet.asked.length;
    await app.compose('withdrawal', '1', exit);
    await app.tickAll();
    await standStill(app.page, nth, where);
    const killed = killAtWrite(app);
    // These clicks end with the page, so nobody waits for them.
    void app.button('Continue').click().catch(() => undefined);
    void app.disclosure.locator('button.primary').click({ timeout: 90_000 }).catch(() => undefined);
    await killed;
    expect(user.wallet.asked.length - before, `${where} ${String(nth)}`).toBe(asks);

    // A record that is half written, or that does not fit the others, would not open at all.
    app = await user.open();
    await app.unlock();
    await app.at('wallet');
    await app.connect();
    if (asks === 1) {
      await app.openNewest();
      await app.expectResult(CONFIRMED);
      left -= 1;
      await app.toWallet();
    } else if (stop !== null) {
      await expect(app.start('withdrawal'), 'no second payment while this one is open').toBeDisabled();
      await app.openNewest();
      if (stop === 'Stop waiting') { // the record says that the wallet may have it, so the chain is asked first
        await chain.mine(40);
        await app.button(app.x('activity.check')).click();
        await expect(app.button(app.x('activity.check'))).toBeEnabled();
      }
      await app.stopWaiting(stop);
      await app.toWallet();
    }
    await app.expectBalance(String(left));
    await expect(app.start('withdrawal')).toBeEnabled();
    expect(await chain.tokensOf(exit)).toBe(asks === 1 ? chain.units('0.9975') : 0n);
  }
});

test('RT-S14: a page that is killed while a backup file is imported opens without a payment, and the import can be made again', async ({ site }) => {
  test.setTimeout(400_000);
  const { chain } = site;
  const first = await (await site.person('payer')).open();
  await first.create();
  await first.connect();
  await first.deposit('10');
  const file = await first.backup();
  await first.compose('withdrawal', '2', (await chain.account()).address);
  await first.authorize();
  await first.handOff();
  await first.expectResult(CONFIRMED); // a payment that the file does not know
  await first.page.close();

  for (const where of ['inside', 'after'] as const) {
    const device = await site.person(`device ${where}`);
    device.words = first.person.words;
    let app = await device.open();
    await app.at('noVault');
    await standStill(app.page, 1, where); // the rows of the file
    const killed = killAtWrite(app);
    void app.restore(file).catch(() => undefined);
    await killed;

    app = await device.open();
    await app.unlock();
    await app.at('needsRecovery');
    await expect(app.view).toContainText(app.x('recovery.importUnfinished'));
    await expect(app.view.getByRole('button', { name: app.h('withdrawal'), exact: true })).toHaveCount(0);
    await app.button(app.x('recovery.startOver')).click();
    await app.restore(file);
    await app.expectViewOnly('7.975');
    await app.page.close();
  }
});

/**
 * One stored payment of this page does not open: the first payload of a record in this `state`, and no other. The rows on the
 * disk stay as they are, since a changed row would close the whole vault. Only the inner seal of the one payment fails, so a
 * payload that is written later opens, and after a reload nothing is damaged.
 */
const breakPayment = (page: Page, state: string): Promise<void> => page.evaluate((wanted) => {
  const decrypt = Reflect.get<SubtleCrypto, 'decrypt'>(SubtleCrypto.prototype, 'decrypt');
  let broken: string | null = null;
  SubtleCrypto.prototype.decrypt = function (this: SubtleCrypto, ...a: Parameters<SubtleCrypto['decrypt']>) {
    const { iv, additionalData } = a[0] as AesGcmParams;
    const text = additionalData === undefined ? '' : new TextDecoder().decode(additionalData);
    if (text.startsWith('["ghostpay.railgun.payload"') && (JSON.parse(text) as unknown[])[4] === wanted) {
      const id = [...(iv as Uint8Array)].join();
      broken ??= id;
      if (id === broken) return Promise.reject(new DOMException('damaged by the test', 'OperationError'));
    }
    return decrypt.apply(this, a);
  };
}, state);

test('RT-S15: a payment record that does not open closes the payments, and it is repaired or cancelled without a second payment', async ({ site }) => {
  test.setTimeout(400_000);
  const { chain } = site;
  const [paid, unpaid] = [(await chain.account()).address, (await chain.account()).address];
  const user = await site.person('payer');
  let app = await atReview(site, paid, user);
  await app.authorize();
  await app.handOff();
  const asked = user.wallet.asked.length;
  await app.page.close();

  // The wallet had this payment, so its record is repaired from the last recovery record and the chain.
  app = await user.open();
  await app.at('locked');
  await breakPayment(app.page, 'submitted');
  await app.unlock();
  await app.at('wallet');
  await app.expectBlocked('block.recordsUnreadable');
  await expect(app.button(/^Cancel this attempt/)).toHaveCount(0);
  await app.button('Repair this record').click();
  await expect(app.button('Repair this record')).toHaveCount(0);
  await expect(app.view.getByText(app.x('block.recordsUnreadable'), { exact: true })).toHaveCount(0);
  await app.openNewest();
  await app.expectResult(CONFIRMED);
  await app.toWallet();
  await app.expectBalance('7.975');
  expect(user.wallet.asked, 'a repair asks for no transaction').toHaveLength(asked);
  expect(await chain.tokensOf(paid)).toBe(chain.units('1.995'));

  // This one never left the device: the page was killed before the wallet was asked.
  await app.connect();
  await app.compose('withdrawal', '1', unpaid);
  await app.tickAll();
  await standStill(app.page, 2, 'inside');
  const killed = killAtWrite(app);
  void app.button('Continue').click().catch(() => undefined);
  await killed;
  app = await user.open();
  await app.at('locked');
  await breakPayment(app.page, 'authorized');
  await app.unlock();
  await app.at('wallet');
  await app.expectBlocked('block.recordsUnreadable');
  await expect(app.button('Repair this record')).toHaveCount(0);
  await app.button(/^Cancel this attempt/).click();
  await app.expectBlocked('block.recordsUnreadable'); // the question alone changes nothing
  await app.tickAll();
  await app.button('Cancel attempt').click();
  await expect(app.button(/^Cancel this attempt/)).toHaveCount(0);
  await app.expectBalance('7.975');
  expect(user.wallet.asked).toHaveLength(asked);
  expect(await chain.tokensOf(unpaid)).toBe(0n);

  // Both results are on the disk: after a reload the records open, and a new payment works.
  await app.reload();
  await app.unlock();
  await app.at('wallet');
  await app.expectBalance('7.975');
  await app.connect();
  await app.compose('withdrawal', '2', unpaid);
  await app.authorize();
  await app.handOff();
  await app.expectResult(CONFIRMED);
  await app.toWallet();
  await app.expectBalance('5.975');
  expect(await chain.tokensOf(unpaid)).toBe(chain.units('1.995'));
});
