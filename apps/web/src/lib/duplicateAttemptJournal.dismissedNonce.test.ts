import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { makeParsed, NOW } from '../test/invoiceFixtures';
import { stubJournalWindow } from '../test/locks';
import { mockRpc } from '../test/mockRpc';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { encodeGuards } from './attemptJournalGuards';
import { enablePaymentGuards, readJournalCopies, updateJournalSnapshot } from './attemptJournalStorage';
import { linkReplacement } from './attemptStatus';
import {
  clearAttemptLocked, migrateBrowserAttempts, readAttempts, recordAttemptNonce, withAttemptJournal, type WalletAttempt,
} from './duplicateAttemptJournal';
import { createPayContext, reviewInvoice } from './pay';
import { preparePayment, sendPayment } from './payExec';
import { clearSession } from './session';
import { connectWallet } from './wallet';

const hash = `0x${'9'.repeat(64)}`;
const cancellation = `0x${'8'.repeat(64)}`;
beforeEach(() => { stubJournalWindow(vi.stubGlobal); });
afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

it('keeps a verified nonce on a dismissed payment for a later cancellation when the original has dropped', async () => {
  const wallet = new MockWallet();
  const { parsed } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
  const review = reviewInvoice(parsed, NOW, { status: 'loaded', manifest: fakeManifest(84532) });
  const ctx = await createPayContext(review, undefined, { nowSeconds: NOW });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const session = await connectWallet({
    id: 'test', name: 'Test wallet', kind: 'injected',
    provider: { request: async (args) => {
      const response = await wallet.request(args);
      if (args.method === 'eth_sendTransaction') await hold;
      return response;
    } },
  }, 84532);
  let dropped = false;
  const rpc = mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_call') return '0x';
    if (method === 'eth_getTransactionReceipt') return null;
    if (method === 'eth_getTransactionByHash' && wallet.sent !== undefined) {
      const sent = wallet.sent;
      const common = { from: sent['from'], chainId: '0x14a34', nonce: '0x7', blockNumber: null, blockHash: null };
      if (params[0] === cancellation) return { ...common, hash: cancellation, to: sent['from'], input: '0x', value: '0x0' };
      if (params[0] === hash) return dropped ? null : { ...common, hash, to: sent['to'], input: sent['data'], value: sent['value'] };
    }
    throw new Error(`unexpected ${method}`);
  });
  const runtime = { rpc, nowSeconds: () => NOW, sleep: () => Promise.resolve() };
  const built = await preparePayment(session, ctx, { usePermit: false }, runtime, () => undefined);
  const sending = sendPayment(session, ctx, built, runtime, () => undefined);
  await vi.waitFor(() => expect(wallet.sent).toBeDefined());
  const pending = readAttempts()[0]!;
  await clearAttemptLocked(pending.id, true);
  release();
  await expect(sending).resolves.toMatchObject({ hash, verification: 'verified', receipt: undefined });
  expect(readAttempts()).toEqual([]);
  const saved = { ...pending, status: 'submitted' as const, hash, nonce: 7 };
  expect(await withAttemptJournal((store) => readAttempts(store))).toEqual([saved]);
  expect((await readJournalCopies()).dismissed).toBe(encodeGuards([saved]));

  dropped = true;
  await migrateBrowserAttempts();
  expect(readAttempts()).toEqual([saved]);
  await expect(linkReplacement(saved.id, cancellation, rpc)).resolves.toMatchObject({ hash, nonce: 7, replacements: [cancellation] });
  expect(rpc.calls.filter((c) => c.method === 'eth_getTransactionByHash').map((c) => c.params[0])).toEqual([hash, cancellation]);
  expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
});

const guard: WalletAttempt = {
  id: '00000000-0000-4000-8000-000000000001', key: `0x${'a'.repeat(64)}`, kind: 'payment',
  chainId: 84532, account: MOCK_ACCOUNT, createdAt: 1, status: 'submitted', hash, txDigest: `0x${'b'.repeat(64)}`,
};

async function seed(active: readonly WalletAttempt[]): Promise<void> {
  await enablePaymentGuards();
  await updateJournalSnapshot(() => ({ snapshot: JSON.stringify(active), dismissed: encodeGuards([guard]), result: undefined }));
}

it('requires the exact hash and action, accepts nonce zero once and refuses a conflicting observation', async () => {
  await seed([]);
  const before = await readJournalCopies();
  await recordAttemptNonce(cancellation, 3, guard);
  await recordAttemptNonce(hash, 3, { ...guard, txDigest: cancellation });
  await recordAttemptNonce(hash, 3, { ...guard, chainId: 1 });
  await recordAttemptNonce(hash, 3, { ...guard, key: cancellation });
  await recordAttemptNonce(hash, 3, { ...guard, account: `0x${'6'.repeat(40)}` });
  expect(await readJournalCopies()).toEqual(before);
  await recordAttemptNonce(hash, 0, guard);
  await recordAttemptNonce(hash, 0, guard);
  await expect(recordAttemptNonce(hash, 1, guard)).rejects.toThrow();
  expect(await readJournalCopies()).toEqual({ ...before, dismissed: encodeGuards([{ ...guard, nonce: 0 }]) });
});

it('refuses an ambiguous nonce write across active and dismissed records without changing either', async () => {
  await seed([{ ...guard, id: '00000000-0000-4000-8000-000000000002' }]);
  const before = await readJournalCopies();
  await expect(recordAttemptNonce(hash, 7, guard)).rejects.toThrow();
  expect(await readJournalCopies()).toEqual(before);
});
