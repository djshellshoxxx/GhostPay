import { afterEach, expect, it, vi } from 'vitest';
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { fakeManifest } from '../test/fakeManifest';
import { makeParsed, NOW } from '../test/invoiceFixtures';
import { installTestLocks, stubJournalWindow } from '../test/locks';
import { mockRpc } from '../test/mockRpc';
import { MockWallet } from '../test/mockWallet';
import { ATTEMPT_JOURNAL_LOCK, readAttempts } from './duplicateAttemptJournal';
import { createPayContext, reviewInvoice } from './pay';
import { PostBroadcastError, preparePayment, sendPayment } from './payExec';
import { clearSession } from './session';
import { connectWallet } from './wallet';

afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

it.each([0, 6])('retains the payment hash if the RPC switches during nonce storage after %i missed lookups', async (misses) => {
  stubJournalWindow(vi.stubGlobal);
  const locks = installTestLocks();
  const wallet = new MockWallet();
  const hash = `0x${'9'.repeat(64)}`;
  const { parsed } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  const review = reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) });
  const ctx = await createPayContext(review, undefined, { nowSeconds: NOW });
  const session = await connectWallet({ id: 'm', name: 'Mock', kind: 'injected', provider: wallet }, 84532);

  let chain = '0x14a34';
  let lookups = 0;
  const leaked: string[] = [];
  const rpc = mockRpc(84532, (method, params) => {
    if (chain === '0x1' && params.includes(hash)) leaked.push(method);
    switch (method) {
      case 'eth_chainId': return chain;
      case 'eth_call': return '0x';
      case 'eth_getBlockByNumber': return checkoutBlock(params[0]);
      case 'eth_getTransactionReceipt': return checkoutReceipt(params[0], wallet.sent);
      case 'eth_getTransactionByHash': {
        if (++lookups <= misses) return null;
        const sent = wallet.sent;
        if (sent === undefined) throw new Error('lookup before wallet send');
        // Another tab takes the lock just before the verified nonce can be saved.
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        void locks.request(ATTEMPT_JOURNAL_LOCK, () => held);
        const request = locks.request.bind(locks);
        locks.request = (name, ...args) => {
          locks.request = request;
          const pending = request(name, ...args);
          queueMicrotask(() => {
            if (name === ATTEMPT_JOURNAL_LOCK && locks.isHeld(name)) chain = '0x1';
            release();
          });
          return pending;
        };
        return { hash, from: sent['from'], to: sent['to'], input: sent['data'], value: sent['value'], chainId: '0x14a34', nonce: '0x7' };
      }
      default: throw new Error(`unexpected ${method}`);
    }
  });
  const runtime = { rpc, nowSeconds: () => NOW, sleep: () => Promise.resolve() };
  const built = await preparePayment(session, ctx, { usePermit: false }, runtime, () => undefined);
  const outcome: unknown = await sendPayment(session, ctx, built, runtime, () => undefined).catch((e: unknown) => e);

  expect(lookups).toBe(misses + 1);
  expect(chain).toBe('0x1');
  expect(wallet.calls.filter(c => c.method === 'eth_sendTransaction')).toHaveLength(1);
  expect(readAttempts()).toMatchObject([{ kind: 'payment', status: 'submitted', hash, nonce: 7 }]);
  expect(outcome).toBeInstanceOf(PostBroadcastError);
  expect(outcome).toMatchObject({ hash });
  expect(leaked).toEqual([]);
});
