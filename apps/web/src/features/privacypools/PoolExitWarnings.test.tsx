// @vitest-environment jsdom
import { createClient, findChain } from '@ghostpay/chain-adapters';
import { Vault, type ExitQuote, type PoolNote } from '@ghostpay/external-pools';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ManifestState } from '../../lib/manifest';
import type { Services } from '../../lib/services';
import { exitWarnings } from './ExitWarnings';
import { SEPOLIA } from './review';
import { setup } from './view.testutil';
import { PASS, approve, button, deposit, find, installBrowser, removeBrowser, type User } from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

const A = '0x9999999999999999999999999999999999999999';
const OTHER = '0x7777777777777777777777777777777777777777';
const CLEAN = '0x5555555555555555555555555555555555555555';
const AMOUNT = /The whole note is withdrawn, so the amount on chain matches the amount deposited/;
const SOON = /The deposit is less than an hour old/;
const UNKNOWN = /The deposit time could not be read/;
const GHOSTPAY = /The destination is a known GhostPay address/;
const REUSE = /Earlier withdrawal destinations are not stored/;

const loaded: ManifestState = {
  status: 'loaded',
  manifest: { router: A, sweepRelayer: OTHER, feeRecipient: OTHER } as unknown as Extract<ManifestState, { status: 'loaded' }>['manifest'],
};

async function quote(user: User): Promise<HTMLButtonElement> {
  await user.type(screen.getByLabelText('Destination address'), A);
  await user.click(screen.getByRole('button', { name: 'Get quote' }));
  return await button('Withdraw') as HTMLButtonElement;
}

describe('what a relayed withdrawal quote warns about', () => {
  it('warns about amount and timing before the Withdraw button, and still withdraws', async () => {
    const user = userEvent.setup();
    const s = setup();
    const inner = s.rpc.request.bind(s.rpc);
    let asked: { method: string; params: readonly unknown[] }[] = [];
    let held = false;
    let answerHead: (() => void) | undefined;
    (s.rpc as { request: typeof inner }).request = (method, params) => {
      asked.push({ method, params });
      if (!held || method !== 'eth_blockNumber') return inner(method, params);
      return new Promise((resolve) => { answerHead = () => { resolve(inner(method, params)); }; });
    };
    await deposit(user, s);
    await approve(s);
    asked = [];
    held = true;
    await user.type(screen.getByLabelText('Destination address'), A);
    await user.click(screen.getByRole('button', { name: 'Get quote' }));
    // The button does not come before its warnings.
    await waitFor(() => { expect(answerHead).toBeDefined(); });
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    answerHead!();
    const withdraw = await button('Withdraw') as HTMLButtonElement;
    for (const text of [AMOUNT, SOON, REUSE]) {
      expect(screen.getByText(text).compareDocumentPosition(withdraw) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    expect(screen.queryByText(GHOSTPAY)).toBeNull();
    const vault = await Vault.open(s.storage, PASS);
    const [note] = await vault.listNotes();
    vault.lock();
    // Timing is judged without telling the node which block or transaction was the deposit.
    const sent = JSON.stringify(asked.map((r) => r.params));
    expect(sent).not.toContain(`"0x${note!.depositBlock.toString(16)}"`);
    expect(sent).not.toContain(note!.depositTx.slice(2));
    expect(withdraw.disabled).toBe(false);
    await user.click(withdraw);
    await find('Withdrawn');
  }, 60_000);

  it('keeps the amount warning for an old deposit and flags a GhostPay destination', async () => {
    const user = userEvent.setup();
    const s = setup();
    (s.services as { loadManifest: Services['loadManifest'] }).loadManifest = () => Promise.resolve(loaded);
    await deposit(user, s);
    await approve(s);
    s.env.block += 14_400n;
    const withdraw = await quote(user);
    screen.getByText(AMOUNT);
    screen.getByText(GHOSTPAY);
    expect(screen.queryByText(SOON)).toBeNull();
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    expect(withdraw.disabled).toBe(false);
    // A second quote carries its own warnings, not the first one's.
    await user.clear(screen.getByLabelText('Destination address'));
    await user.type(screen.getByLabelText('Destination address'), CLEAN);
    await user.click(screen.getByRole('button', { name: 'Get quote' }));
    await button('Withdraw');
    screen.getByText(AMOUNT);
    expect(screen.queryByText(GHOSTPAY)).toBeNull();
  }, 60_000);
});

describe('exitWarnings', () => {
  const NOW = 1_800_000_000;
  const note = (depositBlock: bigint) => ({ depositedAmount: 1000n, depositBlock }) as unknown as PoolNote;
  // The relayer's fee does not change what leaves the pool.
  const quote = { grossAmount: 1000n, netAmount: 900n, destination: A } as unknown as ExitQuote;
  const services = { nowMs: () => NOW * 1000, loadManifest: () => Promise.reject(new Error('unreadable')) };
  const keys = (block: bigint, head: () => unknown) =>
    exitWarnings(note(block), quote, { request: () => Promise.resolve().then(head) }, services);
  const head = (n: bigint) => () => `0x${n.toString(16)}`;

  it.each([
    ['just under an hour', 1000n, head(1299n), ['warnAmount', 'warnSoon', 'warnReuse']],
    ['an hour', 1000n, head(1300n), ['warnAmount', 'warnReuse']],
    ['no known block', 0n, head(5000n), ['warnAmount', 'warnTimeUnknown', 'warnReuse']],
    ['a head behind the deposit', 1000n, head(999n), ['warnAmount', 'warnTimeUnknown', 'warnReuse']],
    ['a negative deposit block', -1n, head(5000n), ['warnAmount', 'warnTimeUnknown', 'warnReuse']],
    ['an inflated head', 1000n, () => '0x10000000', ['warnAmount', 'warnTimeUnknown', 'warnReuse']],
    ['an overflowing head', 1000n, () => `0x${'f'.repeat(800)}`, ['warnAmount', 'warnTimeUnknown', 'warnReuse']],
    ['an answer that is no number', 1000n, () => null, ['warnAmount', 'warnTimeUnknown', 'warnReuse']],
    ['a failed read', 1000n, () => { throw new Error('rpc fault'); }, ['warnAmount', 'warnTimeUnknown', 'warnReuse']],
  ])('judges %s', async (_name, block, answer, expected) => {
    expect(await keys(block, answer)).toEqual(expected.map((k) => `privacyPools.exit.${k}`));
  });

  // The real client: its own limit is 10 s with two retries, far longer than a quote should wait.
  const realRpc = (head: (signal: AbortSignal | undefined) => Promise<string>) => createClient(findChain(SEPOLIA)!, 'https://rpc.test', {
    transport: {
      send(_url, body, { signal }) {
        const { id, method } = JSON.parse(body) as { id: number; method: string };
        const reply = (result: string): string => JSON.stringify({ jsonrpc: '2.0', id, result });
        return method === 'eth_chainId' ? Promise.resolve(reply('0xaa36a7')) : head(signal).then(reply);
      },
    },
  });
  // Settles only if the caller cancels, or after `ms` when that is given.
  const answer = (signal: AbortSignal | undefined, result: string, ms?: number) => new Promise<string>((resolve, reject) => {
    const timer = ms === undefined ? undefined : setTimeout(() => { resolve(result); }, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); });
  });
  const warned = (...names: string[]) => names.map((k) => `privacyPools.exit.${k}`);

  it('gives up on a node that never answers the head read', async () => {
    const rpc = await realRpc((signal) => answer(signal, ''));
    expect(await exitWarnings(note(1000n), quote, rpc, services)).toEqual(warned('warnAmount', 'warnTimeUnknown', 'warnReuse'));
  }, 15_000);

  it('still reads the deposit time from a node that answers within the limit', async () => {
    // 0x513 is 1299, one block short of an hour after the deposit at 1000.
    const rpc = await realRpc((signal) => answer(signal, '0x513', 500));
    expect(await exitWarnings(note(1000n), quote, rpc, services)).toEqual(warned('warnAmount', 'warnSoon', 'warnReuse'));
  });
});
