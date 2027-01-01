import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hash, type Hex } from 'viem';
import { ANSWERS, CONFIRMED, expect, test, type App, type Site } from './railgun/app';
import { loadKeysAndInvoice, makeRequest, openRequest } from './railgun/seller';

// The real app build, the real RAILGUN SDK and prover, and the upstream contracts on a local anvil chain.
// The fee of the contracts is 0.25 % for a shield and for an unshield, and nothing for a transfer inside the pool.

/** A wallet with 9.975 tokens in the pool. */
async function funded(site: Site, name = 'payer'): Promise<App> {
  const app = await (await site.person(name)).open();
  await app.create();
  await app.connect();
  await app.deposit('10');
  await app.expectBalance('9.975');
  return app;
}
const newAddress = async (site: Site): Promise<`0x${string}`> => (await site.chain.account()).address;

test('RT-E04: create a wallet, confirm the words, shield tokens, and see the exact balance', async ({ site }) => {
  const { chain } = site;
  const inContract = await chain.tokensOf(chain.config.deployment.proxy);
  const app = await funded(site);
  const { asked, other, account } = app.person.wallet;
  expect(asked, 'the approval and the deposit').toHaveLength(2);
  expect(other, 'no signature and nothing else').toEqual([]);
  expect(await chain.tokensOf(account.address)).toBe(chain.units('90'));
  expect(await chain.tokensOf(chain.config.deployment.proxy) - inContract, 'the deposit less 0.25 %').toBe(chain.units('9.975'));
});

test('RT-E05: a signed request is paid inside the pool with exact amounts on both sides, and only once', async ({ site }) => {
  const payer = await funded(site);
  const payee = await (await site.person('payee', '0')).open(false);
  const link = await loadKeysAndInvoice(payee, '3');
  await payee.go('railgun.nav');
  await payee.create();
  const request = await makeRequest(payee, link);
  expect(request, 'the request names the 0zk address of the payee').toContain(payee.person.address);
  expect(request, 'and no line of the invoice').not.toContain('Work');

  await openRequest(payer, link, request);
  await payer.at('pay');
  await expect(payer.view).toContainText(payee.person.address);
  await payer.button(payer.x('compose.next')).click();
  await payer.authorize();
  await payer.at('authorizing');
  await payer.handOff();
  await payer.expectResult(CONFIRMED);
  await payer.toWallet();
  await payer.expectBalance('6.975');
  await payee.expectBalance('3');

  await openRequest(payer, link, request);
  await expect(payer.view.getByText(payer.x('input.invoiceAlreadyUsed'))).toBeVisible();
  expect(payer.person.wallet.asked, 'approval, deposit and one payment').toHaveLength(3);

  // The lock of the app also locks RAILGUN.
  await payee.page.getByRole('button', { name: payee.say('app.lock.now'), exact: true }).click();
  await expect(payee.view.getByText(payee.person.address)).toHaveCount(0);
  expect(await payee.holds(payee.person.address)).toBe(false);
});

test('RT-E06: a withdrawal pays the exact amount to a public address', async ({ site }) => {
  const { chain } = site;
  const app = await funded(site);
  const exit = await newAddress(site);
  await app.compose('withdrawal', '2', exit);
  await app.authorize();
  await app.handOff();
  await app.expectResult(CONFIRMED);
  expect(await chain.tokensOf(exit), '2 less 0.25 %').toBe(chain.units('1.995'));
  await app.toWallet();
  await app.expectBalance('7.975');
  expect(app.person.wallet.asked).toHaveLength(3);
});

test('RT-E07: a reload while the wallet asks leads to no second payment, and the late one is found', async ({ site }) => {
  const { chain } = site;
  const app = await funded(site);
  const { wallet } = app.person;
  const exit = await newAddress(site);
  wallet.answer = ANSWERS.wait;
  await app.compose('withdrawal', '2', exit);
  await app.authorize();
  await app.handOff();
  await app.at('handOff');
  await app.reload();
  await app.at('locked');
  expect(await app.holds(app.person.address), 'nothing of the wallet is on the locked page').toBe(false);
  await app.unlock();
  await app.at('wallet');
  await app.expectBlocked('block.paymentOpen');
  expect(wallet.asked, 'the reload asked for nothing').toHaveLength(3);

  // Now the user confirms the question that stayed open in the wallet.
  const [, , late] = wallet.asked;
  if (late === undefined) throw new Error('the wallet has no request');
  await wallet.account.send(late);
  await app.openNewest();
  await app.expectResult(CONFIRMED);
  expect(wallet.asked, 'no second request').toHaveLength(3);
  expect(await chain.tokensOf(exit)).toBe(chain.units('1.995'));
  await app.toWallet();
  await app.expectBalance('7.975');
  await expect(app.start('withdrawal')).toBeEnabled();
});

test('RT-E08: a lock during the proof ends the runtime, and nothing reaches the wallet', async ({ site }) => {
  const app = await funded(site);
  const exit = await newAddress(site);
  await app.compose('withdrawal', '1', exit);
  await app.authorize();
  await expect(app.view.getByText(app.x('progress.keep'), { exact: true })).toBeVisible();
  await expect(app.page.locator('iframe')).toHaveCount(1);
  await app.lock();
  await expect(app.page.locator('iframe'), 'the runtime is gone').toHaveCount(0);
  for (const text of [app.person.address, exit, app.person.words.slice(0, 3).join(' ')]) expect(await app.holds(text)).toBe(false);

  await app.unlock();
  await app.at('wallet');
  await app.expectBlocked('block.paymentOpen');
  await app.openNewest();
  await app.at('result');
  await expect(app.view, 'the stopped payment is not shown as running').toContainText(app.x('activity.stopped'));
  await expect(app.view).not.toContainText(/being generated/);
  await app.stopWaiting('Cancel attempt');
  await app.toWallet();
  await app.expectBalance('9.975');
  await expect(app.start('withdrawal')).toBeEnabled();
  expect(app.person.wallet.asked, 'approval and deposit only').toHaveLength(2);
});

test('ASMV-F1: a wallet that names the hash of another transaction does not close the wallet for good', async ({ site }) => {
  const { chain } = site;
  const app = await (await site.person('payer')).open();
  const { wallet } = app.person;
  const { account } = wallet;
  /** Another transaction of the same account that is on the chain. */
  const unrelated = (): Promise<Hash> => account.send({ to: account.address, value: '0x1' });
  await app.create();
  await app.connect();

  // The deposit is sent, but the wallet names another transaction for it.
  await app.compose('deposit', '10');
  await app.authorize();
  await app.handOff();
  let landed = '';
  wallet.answer = async (tx, send) => { landed = await send(tx); return unrelated(); };
  await app.handOff();
  await app.expectResult(CONFIRMED);
  expect(landed).not.toBe('');
  await expect(app.view, 'W5-REQUEST-4: the page names the transaction of the deposit').toContainText(landed);
  await app.toWallet();
  await app.expectBalance('9.975');

  // The withdrawal is never sent, and the wallet names another transaction for it.
  const exit = await newAddress(site);
  wallet.answer = unrelated;
  await app.compose('withdrawal', '2', exit);
  await app.authorize();
  await app.handOff();
  await app.at('submitted');
  await chain.mine(30);
  await app.button(app.x('activity.check')).click();
  await app.at('submitted');
  await app.stopWaiting('Stop waiting');
  await app.toWallet();
  await app.expectBalance('9.975');
  expect(await chain.tokensOf(exit)).toBe(0n);
  await expect(app.start('withdrawal')).toBeEnabled();
  expect(wallet.asked).toHaveLength(3);
});

test('V5-FIX-1: an approval that the wallet replaced with a higher fee does not stop the deposit', async ({ site }) => {
  const { chain } = site;
  const app = await (await site.person('payer')).open();
  const { wallet } = app.person;
  await app.create();
  await app.connect();
  let approval: Awaited<ReturnType<typeof wallet.account.speedUp>> | undefined;
  wallet.answer = async (tx) => {
    wallet.answer = ANSWERS.sign;
    approval = await wallet.account.speedUp(tx);
    return approval.named;
  };
  await app.compose('deposit', '10');
  await app.authorize();
  await app.handOff();
  if (approval === undefined) throw new Error('the wallet has no approval');
  expect([await chain.landed(approval.named), await chain.landed(approval.mined)], 'the wallet named the approval that never lands').toEqual([false, true]);
  // The app first waits for the receipt of the named hash. Then it reads the allowance and asks for the deposit by itself.
  await app.handOff();
  await app.expectResult(CONFIRMED);
  await app.toWallet();
  await app.expectBalance('9.975');
  expect(wallet.asked, 'one approval and one deposit').toHaveLength(2);
});

test('W6-APPROVAL-1: an approval that the user lowered in the wallet sends no deposit, and says why', async ({ site }) => {
  const { chain } = site;
  const app = await (await site.person('payer')).open();
  const { wallet } = app.person;
  await app.create();
  await app.connect();
  wallet.answer = (tx, send) => {
    wallet.answer = ANSWERS.sign;
    const { args } = decodeFunctionData({ abi: erc20Abi, data: tx.data as Hex });
    return send({ ...tx, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [args[0] as Hex, chain.units('4')] }) });
  };
  await app.compose('deposit', '10');
  await app.authorize();
  await app.handOff();
  await app.at('notSent');
  await expect(app.view.getByRole('alert')).toContainText('Token approval too low');
  // The button asks the chain first. The approval is still too low, so the wallet gets no question.
  await app.view.getByLabel(app.x('activity.maybeOpen')).check();
  await app.button(app.x('activity.retry')).click();
  await expect(app.view.getByRole('alert')).toContainText('no deposit was sent');
  await app.at('notSent');
  expect(wallet.asked, 'the approval only').toHaveLength(1);
  expect(await chain.tokensOf(wallet.account.address), 'no token left the account').toBe(chain.units('100'));
});

test('ASMV-F2: a second refusal in the wallet is never shown as sent', async ({ site }) => {
  const app = await funded(site);
  const { wallet } = app.person;
  const exit = await newAddress(site);
  const again = async (): Promise<void> => {
    await app.view.getByLabel(app.x('activity.maybeOpen')).check();
    await app.button(app.x('activity.retry')).click();
    await app.handOff();
  };
  wallet.answer = ANSWERS.refuse;
  await app.compose('withdrawal', '2', exit);
  await app.authorize();
  await app.handOff();
  // The status and the chain check of the package have several texts for "sent". The app's own text says "nothing was sent".
  const wasSent = /\bSent, |(?:transaction|deposit) was sent|was sent and|Do not (?:send it|deposit) again|waiting for the chain/i;
  const chainCheck = app.view.getByRole('region', { name: /^Chain check/ });
  const neverSent = async (when: string): Promise<void> => {
    await app.at('notSent');
    await expect(chainCheck, `${when}: a chain check speaks about a transaction`).toHaveCount(0);
    await expect(app.view, when).not.toContainText(wasSent);
  };
  await neverSent('the first refusal');
  await again();
  await neverSent('the second refusal');
  await app.button(app.x('activity.check')).click();
  await expect(app.view).toContainText(app.x('activity.notSentOpen'));
  await neverSent('a check of the chain');
  // The list of payments and the same payment opened from it.
  await app.toWallet();
  await expect(app.region('payments')).toContainText(app.h('notSent'));
  await expect(app.region('payments')).not.toContainText(wasSent);
  await app.openNewest();
  await neverSent('opened from the list');

  wallet.answer = ANSWERS.sign;
  await again();
  await app.expectResult(CONFIRMED);
  await expect(chainCheck, 'a payment that was sent has a chain check').toBeVisible();
  await app.toWallet();
  await app.expectBalance('7.975');
  expect(wallet.asked, 'two for the deposit, two refused, one sent').toHaveLength(5);
  expect(await site.chain.tokensOf(exit)).toBe(site.chain.units('1.995'));
});

test('ASMV-F3: an approval file that is withdrawn while the question of the app is open stops the payment', async ({ site }) => {
  const app = await funded(site);
  const { wallet, expected } = app.person;
  const exit = await newAddress(site);
  await app.compose('withdrawal', '2', exit);
  await app.authorize();
  await expect(app.disclosure).toBeVisible({ timeout: 120_000 });
  site.setConfig(null);
  expected.push(/^404 \/railgun-local\.json$/, /^Failed to load resource: the server responded with a status of 404/);
  await app.disclosure.locator('button.primary').click();
  await app.at('notSent');
  await expect(app.view.getByRole('alert')).toBeVisible();
  expect(wallet.asked, 'the wallet got nothing').toHaveLength(2);

  // The approval is back, and so is the payment.
  site.setConfig(site.chain.config);
  await app.view.getByLabel(app.x('activity.maybeOpen')).check();
  await app.button(app.x('activity.retry')).click();
  await app.handOff();
  await app.expectResult(CONFIRMED);
  await app.toWallet();
  await app.expectBalance('7.975');
  expect(wallet.asked).toHaveLength(3);
});
