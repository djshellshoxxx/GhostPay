import { CONFIRMED, expect, test, type App, type Site } from './railgun/app';
import { APP_DB, dumpApp, tryWrite } from './railgun/storage';

// The storage rows that need a browser: the Web Lock, the real quota, and a real transaction that aborts.
// src/features/railgun/storage/*.test.ts cover the same rows with a memory database.

/** A wallet with 9.975 tokens in the pool, at the review of a withdrawal. */
async function atReview(site: Site, exit: string): Promise<App> {
  const app = await (await site.person('payer')).open();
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
