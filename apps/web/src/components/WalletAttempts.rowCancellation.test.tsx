// @vitest-environment jsdom
import { createClient, findChain, RpcHttpError } from '@ghostpay/chain-adapters';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WalletAttempts } from './WalletAttempts';
import {
  beginAttempt, clearAttemptLocked, finishReturnedAttempt, readAttempts, withAttemptJournal,
} from '../lib/duplicateAttemptJournal';
import { clearSession } from '../lib/session';
import type { WalletSession } from '../lib/wallet';
import { MockWallet } from '../test/mockWallet';

const account = `0x${'1'.repeat(40)}` as const;
const chainId = 84532;
const hashA = `0x${'a'.repeat(64)}`;
const hashB = `0x${'b'.repeat(64)}`;
async function record(hash: string): Promise<string> {
  const attempt = await withAttemptJournal((store) => beginAttempt({ account, chainId, key: hash, kind: 'payment' }, store));
  await finishReturnedAttempt(attempt, hash);
  return attempt.id;
}
function check(hash: string): void {
  const row = screen.getByText(hash).closest('li');
  if (row === null) throw new Error('Missing attempt row');
  fireEvent.click(within(row).getByRole('button', { name: 'Check status on my RPC' }));
}
beforeEach(() => { clearSession(); localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { cleanup(); clearSession(); });

it('cancels a removed attempt during RPC backoff without disabling the other row on the same client', async () => {
  const id = await record(hashA);
  await record(hashB);
  const provider = new MockWallet({ account, chainId });
  const wallet: WalletSession = { account, chainId, wallet: { id: account, name: 'Test wallet', kind: 'injected', provider } };
  const chain = findChain(chainId);
  if (chain === undefined) throw new Error('Missing test chain');
  let resume!: () => void;
  const backoff = new Promise<void>((resolve) => { resume = resolve; });
  const sleep = vi.fn(() => backoff);
  let firstSignal: AbortSignal | undefined;
  const lookups: string[] = [];
  const receipts: string[] = [];
  const rpc = await createClient(chain, 'https://rpc.test', {
    retries: 1, sleep, random: () => 0.5,
    transport: {
      send(_url, body, options) {
        const request = JSON.parse(body) as { id: number; method: string; params: [string] };
        if (request.method === 'eth_getTransactionByHash') {
          lookups.push(request.params[0]);
          if (lookups.length === 1) { firstSignal = options.signal; return Promise.reject(new RpcHttpError(503)); }
        } else if (request.method === 'eth_getTransactionReceipt') receipts.push(request.params[0]);
        else if (request.method !== 'eth_chainId') throw new Error('Unexpected RPC method');
        return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: request.method === 'eth_chainId' ? '0x14a34' : null }));
      },
    },
  });
  render(<StrictMode><WalletAttempts wallet={wallet} getRpc={() => Promise.resolve(rpc)} /></StrictMode>);
  await screen.findByText(hashA);
  check(hashA);
  await waitFor(() => { expect(sleep).toHaveBeenCalledOnce(); });
  expect(firstSignal?.aborted).toBe(false);
  // Another journal writer clears only A while its retry is waiting.
  await act(async () => { await clearAttemptLocked(id, true); });
  expect(screen.queryByText(hashA)).toBeNull();
  expect(firstSignal?.aborted).toBe(true);
  check(hashB);
  await waitFor(() => { expect(receipts).toEqual([hashB]); });
  await act(async () => { resume(); await backoff; });
  expect(lookups).toEqual([hashA, hashB]);
  expect(receipts).toEqual([hashB]);
  expect(readAttempts().map((entry) => entry.hash)).toEqual([hashB]);
  expect(provider.calls).toEqual([]);
});
