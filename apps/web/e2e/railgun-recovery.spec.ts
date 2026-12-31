import { CONFIRMED, FILE_PASS, PASS, expect, test, type App, type Site } from './railgun/app';
import { APP_DB, ENGINE_DB, copyDatabase, deleteDatabase, railgunStores } from './railgun/storage';

// Recovery drills with the real SDK. After each loss the balance has to be the exact one that the chain gives.
//
// Shipped policy: a lost payment record cannot be accepted while the owner decision OD-18 is open, so such a wallet can
// only be viewed. The way with an accepted loss does not exist in the app. These tests cover it with the switch on:
// - packages/settlement-railgun/src/ui-model-r2-recovery.test.ts, "REG-2 real restore: loss, wait, acceptance with the
//   consent of the view, accepted report"
// - src/features/railgun/flow/session.test.ts, "from the words alone: the record is lost, the user accepts it after
//   enough blocks, and only the owner switch opens spends"

/** A wallet with 9.975 tokens in the pool, and the tab that shows it. */
async function funded(site: Site): Promise<App> {
  const app = await (await site.person('payer')).open();
  await app.create();
  await app.connect();
  await app.deposit('10');
  await app.expectBalance('9.975');
  return app;
}
async function withdraw(app: App, amount: string): Promise<void> {
  await app.compose('withdrawal', amount, (await app.chain.account()).address);
  await app.authorize();
  await app.handOff();
  await app.expectResult(CONFIRMED);
  await app.toWallet();
}

test('RT-R02: without the app database, the words and the backup file bring back the exact balance, and payments stay closed', async ({ site }) => {
  let app = await funded(site);
  const { person } = app;
  const file = await app.backup();
  for (const secret of [person.words.slice(0, 2).join(' '), person.address, FILE_PASS, PASS]) expect(file).not.toContain(secret);
  await withdraw(app, '2'); // the file does not know this payment
  await app.page.close();

  const page = await person.quietPage();
  expect(await railgunStores(page)).toEqual(['ghostpay.railgun.anchor', APP_DB, ENGINE_DB].sort());
  await deleteDatabase(page, APP_DB);
  await page.close();

  app = await person.open();
  await app.restore(file);
  await app.at('loss');
  expect(await app.holds(person.words.slice(0, 3).join(' ')), 'the words are not on the page any more').toBe(false);
  await app.expectViewOnly('7.975');
  // A file has no proof of its age. So the vault counts as old until the loss is accepted, which this version does not
  // offer: the next unlock asks for the words again, and the balance is the same.
  await app.reload();
  await app.unlock();
  await app.at('needsRecovery');
  await expect(app.view).toContainText(app.x('recovery.rolledBack'));
  await app.restoreAgain();
  await app.expectViewOnly('7.975');
  expect(person.wallet.asked, 'a restore asks the wallet for nothing').toHaveLength(3);
});

test('RT-R03: on a new device the words alone give the exact balance, and the app says that nothing can be paid', async ({ site }) => {
  const old = await funded(site);
  await withdraw(old, '2');

  const device = await site.person('new device');
  device.words = old.person.words;
  const app = await device.open();
  const form = app.region('restore');
  await form.getByRole('radio', { name: app.x('restore.fromWords'), exact: true }).check();
  await expect(form, 'the limit is named before the restore').toContainText(app.x('restore.viewOnly'));
  await expect(form).toContainText(app.x('restore.wordsOnly'));
  await app.restore(null);
  await app.expectViewOnly('7.975');
  await expect(app.view.getByText(old.person.address, { exact: true })).toBeVisible();
  await expect(app.region('request').getByRole('button', { name: app.x('request.make'), exact: true })).toBeDisabled();
  await app.reload();
  await app.unlock();
  await app.at('wallet');
  await app.expectBalance('7.975');
  await app.expectBlocked('block.journalLost');
  expect(device.wallet.asked).toEqual([]);
});

test('RT-R04: without the engine database the words bring everything back, and payments go on', async ({ site }) => {
  let app = await funded(site);
  const { person } = app;
  await app.page.close();
  const page = await person.quietPage();
  await deleteDatabase(page, ENGINE_DB);
  await page.close();

  app = await person.open();
  await app.unlock();
  await app.at('needsRecovery');
  await expect(app.view).toContainText(app.x('recovery.engineEmpty'));
  await app.restoreAgain();
  await app.at('wallet');
  await app.expectBalance('9.975');
  await app.connect();
  await withdraw(app, '2');
  await app.expectBalance('7.975');
});

test('RT-R05: an older copy of the app database is noticed, the balance is exact, and payments stay closed', async ({ site }) => {
  let app = await funded(site);
  const { person } = app;
  const { page } = app;
  await app.lock();
  expect(await copyDatabase(page, APP_DB, 'drill-copy')).toBeGreaterThan(3);
  await app.unlock();
  await app.at('wallet');
  await app.connect();
  await withdraw(app, '2');
  await page.close();

  const quiet = await person.quietPage();
  await copyDatabase(quiet, 'drill-copy', APP_DB);
  await quiet.close();

  app = await person.open();
  await app.unlock();
  await app.at('needsRecovery');
  await expect(app.view).toContainText(app.x('recovery.rolledBack'));
  await app.restoreAgain();
  await app.expectViewOnly('7.975');
  expect(person.wallet.asked).toHaveLength(3);
});

test('V3-ASM-F2: a restore that a lock, a reload or a crash stops is never called an unseen wallet, and it can start again', async ({ site }) => {
  const old = await funded(site);
  const device = await site.person('new device');
  device.words = old.person.words;
  let app = await device.open();
  const neverCalledNew = async (): Promise<void> => {
    await expect(app.view).not.toContainText(app.x('recovery.walletUnseen'));
    await expect(app.view).not.toContainText(app.x('seed.lostFirst'));
  };

  // 1. The runtime does not start, so the restore stops before the app knows the address.
  // A request that is held gets no answer at all, also later. So the restore stands still until something stops it.
  const gate = { holds: false, held: 0 };
  await app.at('noVault'); // the check of the runtime files has read the same file before
  await device.context.route('**/railgun-runtime/index.html*', async (route) => {
    if (gate.holds) gate.held += 1;
    else await route.continue();
  });
  for (const [i, stop] of (['lock', 'crash', 'reload'] as const).entries()) {
    gate.holds = true;
    await app.restore(null);
    await expect.poll(() => gate.held, 'the vault is written, and the runtime was asked for').toBe(i + 1);
    await app.at('unlocking');
    gate.holds = false;
    if (stop === 'lock') await app.lock();
    if (stop === 'reload') await app.reload();
    if (stop === 'crash') {
      const crashed = app.page.waitForEvent('crash');
      void (await device.context.newCDPSession(app.page)).send('Page.crash').catch(() => undefined); // it gives no answer
      await crashed;
      await app.page.close();
      app = await device.open();
    }
    // A reload ends the frame of the runtime first. The app can then still take the unfinished vault away by itself.
    await app.at('locked', ...(stop === 'reload' ? ['noVault' as const] : []));
    if (await app.heading.innerText() === app.h('locked')) {
      await app.unlock();
      await app.at('needsRecovery');
      await expect(app.view).toContainText(app.x('recovery.importUnfinished'));
      await neverCalledNew();
      await app.button(app.x('recovery.startOver')).click();
      await app.at('noVault');
      expect(await railgunStores(app.page)).toEqual([]);
    }
    await neverCalledNew();
  }

  // 2. The chain does not answer, so the restore stops in the scan. The wallet is known by then.
  await stopInScan(app);
  await expect(app.view).toContainText(app.x('recovery.restoreRequired'));
  await neverCalledNew();
  // The note "a restore is running" in the vault ends after 5 minutes. E2E-RG-01 below is about the time before that.
  await app.page.evaluate(() => { const real = Date.now.bind(Date); Date.now = () => real() + 301_000; });
  await app.restoreAgain();
  await app.expectViewOnly('9.975');
});

/** Starts a restore from the words, holds the answer of the chain, locks, and unlocks. */
async function stopInScan(app: App): Promise<void> {
  let scans = 0;
  await app.person.context.route('**/rpc', async (route) => {
    if (route.request().postData()?.includes('eth_getLogs') === true) scans += 1;
    else await route.continue();
  });
  await app.restore(null);
  await expect.poll(() => scans, 'the scan has asked the chain').toBeGreaterThan(0);
  await app.at('restoring');
  await app.lock();
  await app.person.context.unroute('**/rpc');
  await app.unlock();
  await app.at('needsRecovery');
}

test('E2E-RG-01: a restore that a lock stopped in the scan can start again at once', async ({ site }) => {
  const old = await funded(site);
  const device = await site.person('new device');
  device.words = old.person.words;
  const app = await device.open();
  await stopInScan(app);
  await app.restoreAgain();
  const refused = app.view.getByText('Another restore is running, for example in another tab.');
  await expect(refused.or(app.heading.filter({ hasText: app.h('loss') }))).toBeVisible({ timeout: 120_000 });
  // Known defect, and the fix is not in the tests. The restore keeps a note in the vault for 300 s (`leaseSeconds` of
  // restoreRailgunWallet), and a lock gives it no time to end the note. Until then the app names another tab, although
  // this tab holds the only lock. Nothing is lost: the same restore works after 5 minutes, see V3-ASM-F2 above.
  test.fail(true, 'after a lock in the scan the app refuses the next restore for up to 5 minutes and blames another tab');
  await expect(refused).toHaveCount(0, { timeout: 1_000 });
});

test('a deletion leaves nothing of RAILGUN in the browser and says before that a restored wallet can only be viewed', async ({ site }) => {
  const app = await funded(site);
  await app.button(app.x('danger.button')).click();
  await expect(app.view.getByRole('alertdialog')).toContainText(app.x('restore.viewOnly'));
  await app.view.getByLabel(app.x('danger.understood'), { exact: true }).check();
  await app.button(app.x('danger.confirm')).click();
  await app.at('noVault');
  expect(await railgunStores(app.page)).toEqual([]);
});
