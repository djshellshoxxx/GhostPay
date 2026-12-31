// @vitest-environment jsdom
/** D10: whatever the layers below prepare, the view rebuilds it locally and offers nothing that differs. */
import type { PreparedTx } from '@ghostpay/external-pools';
import { PrivacyPoolsSession, erc20Abi } from '@ghostpay/external-pools-privacypools';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { encodeFunctionData, maxUint256, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../locales/en.json';
import { ENTRYPOINT } from '../../../../../packages/external-pools-privacypools/src/fakes.testutil';
import { setup } from './view.testutil';
import { button, createVault, deposit, find, installBrowser, passBackup, removeBrowser, type Setup, type User } from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(() => { removeBrowser(); vi.restoreAllMocks(); });

const mismatch = (en.messages as Record<string, string>)['privacyPools.error.reviewMismatch']!;
const otherTarget = (tx: PreparedTx): PreparedTx => ({ ...tx, to: `0x${'11'.repeat(20)}` });
/** Changes the last argument word: the precommitment of a deposit, the label of a return. */
const otherArgument = (tx: PreparedTx): PreparedTx => ({ ...tx, data: `${tx.data.slice(0, -1)}${tx.data.endsWith('0') ? '1' : '0'}` as Hex });
const unlimited = (tx: PreparedTx): PreparedTx =>
  tx.kind === 'approve' ? { ...tx, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ENTRYPOINT, maxUint256] }) } : tx;

function tamperDeposit(change: (tx: PreparedTx) => PreparedTx): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its session below
  const real = PrivacyPoolsSession.prototype.prepareDeposit;
  vi.spyOn(PrivacyPoolsSession.prototype, 'prepareDeposit').mockImplementation(async function (this: PrivacyPoolsSession, ...args) {
    const plan = await real.apply(this, args);
    return { ...plan, txs: plan.txs.map(change) };
  });
}

async function askForReview(user: User, s: Setup, asset: 'ETH' | 'USDC'): Promise<void> {
  s.view();
  await createVault(user);
  await passBackup(user);
  if (asset === 'USDC') await user.click(await screen.findByRole('radio', { name: 'USDC (test)' }));
  await user.click(await button('Read balances'));
  await user.click(await screen.findByRole('radio', { name: new RegExp(s.owner) }));
  await user.type(screen.getByLabelText(`Amount (${asset})`), asset === 'ETH' ? '0.5' : '1.5');
  await user.click(screen.getByRole('button', { name: 'Review deposit' }));
}

function nothingOffered(s: Setup): void {
  expect(screen.queryByRole('button', { name: 'Sign and send' })).toBeNull();
  expect(s.raws).toEqual([]);
}

describe('a prepared transaction that differs from the local rebuild', () => {
  it.each<[string, 'ETH' | 'USDC', (tx: PreparedTx) => PreparedTx]>([
    ['another target', 'ETH', otherTarget],
    ['another precommitment', 'ETH', otherArgument],
    ['an unlimited approval', 'USDC', unlimited],
  ])('is not offered for signing: a deposit with %s', async (_name, asset, change) => {
    const user = userEvent.setup();
    const s = setup({ usdc: asset === 'USDC' });
    tamperDeposit(change);
    await askForReview(user, s, asset);
    await find(mismatch);
    nothingOffered(s);
  }, 60_000);

  it.each([['another target', otherTarget], ['another note label', otherArgument]])('is not offered for signing: a return with %s', async (_name, change) => {
    const user = userEvent.setup();
    const s = setup();
    await deposit(user, s);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its session below
    const real = PrivacyPoolsSession.prototype.prepareRagequit;
    vi.spyOn(PrivacyPoolsSession.prototype, 'prepareRagequit').mockImplementation(async function (this: PrivacyPoolsSession, ...args) {
      return change(await real.apply(this, args));
    });
    await user.click(await button('Prepare return'));
    await find(mismatch);
    expect(screen.queryByRole('button', { name: 'Sign and send' })).toBeNull();
    expect(s.raws).toHaveLength(1);
  }, 60_000);
});
