import { describe, expect, it, vi } from 'vitest';
import { keccak256, toHex, type Address, type Hex } from 'viem';
import type { AuthorizedSubmission } from '@ghostpay/settlement-railgun';
import { type AttemptStorage, readAttempts } from '../../../lib/duplicateAttemptJournal';
import { WalletBroadcastError, WalletRequestRejectedError, WalletSubmissionUnknownError, pollReceipt, sendViaWallet, walletAttemptKey, type WalletSession } from '../../../lib/wallet';
import type { WalletDeps } from '../contract';
import { installTestLocks } from '../../../test/locks';
import { MockWallet } from '../../../test/mockWallet';
import { SubmitError, approvalState, recordedHash, sendStep, sendableOf, sendScope, type Sendable } from './submit';

const PROXY: Hex = `0x${'aa'.repeat(20)}`;
const TOKEN: Hex = `0x${'bb'.repeat(20)}`;
const ID = `sha256:${'cd'.repeat(32)}`;
const HASH: Hex = `0x${'99'.repeat(32)}`;
const APPROVE: Hex = '0x095ea7b3';
const SHIELD: Hex = '0x044a40c3';
const tx = (to: Hex, data: Hex, over: object = {}) => ({ chainId: 31337, to, data, value: 0n, gasLimit: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, ...over });
const authorized = (txs: readonly object[] = [tx(TOKEN, APPROVE), tx(PROXY, SHIELD)]): AuthorizedSubmission => ({ intentDigest: ID, operation: 'deposit', transactions: txs, fees: { expiresAt: 500 } }) as unknown as AuthorizedSubmission;
const FROM: Address = `0x${'55'.repeat(20)}`;
const rules = { proxy: PROXY, token: TOKEN, from: FROM, amount: 1_000n, txKeccak: [keccak256(APPROVE), keccak256(SHIELD)] };
const session = (over: Partial<WalletSession> = {}): WalletSession => ({ wallet: { id: 'w', name: 'w', kind: 'injected', provider: new MockWallet({ chainId: 31337 }) }, account: FROM, chainId: 31337, ...over });
const wallet = (send: WalletDeps['send']) => ({ send: vi.fn(send), attemptKey: walletAttemptKey });
const live = (): void => undefined;
const approved = (): Promise<void> => Promise.resolve();

describe('hand-off to the wallet', () => {
  it('names the steps and keeps its own copy of the authorized transactions', () => {
    const source = [tx(TOKEN, APPROVE), tx(PROXY, SHIELD)];
    const s = sendableOf(authorized(source), rules);
    expect(s.steps.map((x) => x.kind)).toEqual(['approval', 'settlement']);
    (source[1] as { data: Hex }).data = '0xdead';
    expect(s.steps[1]?.tx.data).toBe(SHIELD);
    expect(sendableOf(authorized([tx(PROXY, SHIELD)]), rules).steps.map((x) => x.kind)).toEqual(['settlement']);
  });

  it('RT-F06: refuses a wrong target, value, chain or byte before the wallet is asked', async () => {
    const bad: Record<string, readonly object[]> = {
      'no transaction': [], 'three transactions': [tx(TOKEN, APPROVE), tx(TOKEN, APPROVE), tx(PROXY, SHIELD)], 'settlement to another contract': [tx(TOKEN, SHIELD)], 'approval to another contract': [tx(PROXY, APPROVE), tx(PROXY, SHIELD)],
      'wrong order': [tx(PROXY, SHIELD), tx(TOKEN, APPROVE)], value: [tx(PROXY, SHIELD, { value: 1n })], 'another chain': [tx(PROXY, SHIELD, { chainId: 11155111 })], bytes: [tx(PROXY, '0x044a40c4')],
    };
    for (const [name, txs] of Object.entries(bad)) expect(() => sendableOf(authorized(txs), rules), name).toThrow(SubmitError);

    // The same checks run again on what is about to leave, against the session of that moment.
    const s = sendableOf(authorized(), rules);
    const w = wallet(() => Promise.resolve(HASH));
    const with1 = (over: object): Sendable => ({ ...s, steps: s.steps.map((x) => ({ ...x, tx: { ...x.tx, ...over } })) });
    for (const [name, changed, on] of [
      ['target', with1({ to: `0x${'ee'.repeat(20)}` }), session()], ['value', with1({ value: 1n }), session()], ['chain', with1({ chainId: 1 }), session()], ['bytes', with1({ data: '0xdead' }), session()], ['session', s, session({ chainId: 11155111 })], ['account', s, session({ account: PROXY })],
    ] as const) {
      const r = await sendStep(w, on, changed, 1, live, approved);
      expect(r, name).toMatchObject({ k: 'not-sent', refused: false });
      expect(r.k === 'not-sent' && r.error instanceof SubmitError, name).toBe(true);
    }
    expect(await sendStep(w, session(), s, 2, live, approved)).toMatchObject({ k: 'not-sent' });
    expect(w.send).not.toHaveBeenCalled();
  });

  it('asks the wallet for exactly the authorized call, as one logical action of this payment and step', async () => {
    const w = wallet(() => Promise.resolve(HASH));
    const s = sendableOf(authorized(), rules);
    const on = session();
    expect(await sendStep(w, on, s, 1, live, approved)).toEqual({ k: 'sent', hash: HASH });
    expect(w.send.mock.calls[0]).toEqual([on, { to: PROXY, data: SHIELD, value: 0n }, live, { kind: 'transaction', logicalAction: true, scope: `railgun:${ID}:1`, beforeAttemptReservation: approved, onWalletRequest: expect.any(Function) as unknown }]);
  });

  it('RT-F07: only a refusal by the wallet and an error before the hand-off count as not sent', async () => {
    const s = sendableOf(authorized(), rules);
    const after = (e: Error) => wallet((_s, _t, _c, o) => { o?.onWalletRequest?.(); return Promise.reject(e); });
    expect(await sendStep(after(new WalletRequestRejectedError()), session(), s, 0, live, approved)).toMatchObject({ k: 'not-sent', refused: true });
    expect(await sendStep(wallet(() => Promise.reject(new Error('disclosure closed'))), session(), s, 0, live, approved)).toMatchObject({ k: 'not-sent', refused: false });
    expect(await sendStep(after(new WalletBroadcastError(HASH)), session(), s, 0, live, approved)).toEqual({ k: 'sent', hash: HASH });
    for (const e of [new WalletSubmissionUnknownError(-32603), new WalletSubmissionUnknownError(undefined, true), new Error('anything')]) expect(await sendStep(after(e), session(), s, 0, live, approved)).toMatchObject({ k: 'unknown' });
    // A hash is evidence, also when the hand-off was not announced.
    expect(await sendStep(wallet(() => Promise.reject(new WalletBroadcastError(HASH))), session(), s, 0, live, approved)).toEqual({ k: 'sent', hash: HASH });
  });

  it('finds the hash of an earlier hand-off in the attempt journal from the payment alone', async () => {
    installTestLocks();
    const items = new Map<string, string>();
    const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); }, removeItem: (k: string) => { items.delete(k); } } as AttemptStorage;
    const s = sendableOf(authorized(), rules);
    const w: Pick<WalletDeps, 'send' | 'attemptKey'> = { attemptKey: walletAttemptKey, send: (a, b, c, o) => sendViaWallet(a, b, c, { ...(o as NonNullable<typeof o>), storage }) };
    expect(await sendStep(w, session(), s, 1, live, approved)).toEqual({ k: 'sent', hash: HASH });
    const attempts = readAttempts(storage);
    expect(recordedHash(w, attempts, ID, 1)).toBe(HASH);
    expect(recordedHash(w, attempts, ID, 0)).toBeNull();
    expect(recordedHash(w, attempts, `sha256:${'00'.repeat(32)}`, 1)).toBeNull();
    expect(sendScope(ID, 1)).toBe(`railgun:${ID}:1`);
    // The same step again is refused by the journal before the wallet is asked.
    expect(await sendStep(w, session(), s, 1, live, approved)).toMatchObject({ k: 'not-sent', refused: false });
  });
});

describe('approval', () => {
  const s = sendableOf(authorized(), rules);
  const receipt = (over: object = {}) => ({ transactionHash: HASH, to: TOKEN, from: FROM, status: '0x1', blockNumber: '0x10', blockHash: `0x${'77'.repeat(32)}`, logs: [], ...over });
  /** A chain with this receipt under the hash of the wallet. The token allows `allowance`. */
  const rpc = (r: unknown, allowance: unknown = toHex(0n, { size: 32 })) => ({
    request: vi.fn<(m: string, params: readonly unknown[]) => Promise<unknown>>((m) => Promise.resolve(m === 'eth_getTransactionReceipt' ? r : m === 'eth_call' ? allowance : { hash: `0x${'77'.repeat(32)}`, number: '0x10' })),
  });
  const word = (n: bigint): Hex => toHex(n, { size: 32 });
  const ALL = word(2n ** 256n - 1n);
  const sleep = (): Promise<void> => Promise.resolve();
  const ask = (chain: ReturnType<typeof rpc>): Promise<string> => approvalState(pollReceipt, chain, HASH, s, sleep);

  it('RT-F05: counts as confirmed only with a successful receipt of this account and token', async () => {
    const state = (r: unknown, allowance?: Hex): Promise<string> => ask(rpc(r, allowance));
    expect(await state(receipt(), ALL)).toBe('confirmed');
    expect(await state(receipt({ status: '0x0' }))).toBe('reverted');
    expect(await state(null)).toBe('unknown');
    expect(await state(receipt({ to: PROXY }))).toBe('unknown');
    expect(await state(receipt({ from: `0x${'66'.repeat(20)}` }))).toBe('unknown');
    expect(await approvalState(pollReceipt, { request: () => Promise.reject(new Error('down')) }, HASH, s, sleep)).toBe('unknown');
  });

  it('W6-APPROVAL-1: an approval on the chain counts only when the allowance covers the amount', async () => {
    const read = (allowance: unknown): Promise<string> => ask(rpc(receipt(), allowance));
    for (const enough of [1_000n, 1_001n, 2n ** 256n - 1n]) expect(await read(word(enough))).toBe('confirmed');
    for (const less of [0n, 1n, 999n]) expect(await read(word(less)), String(less)).toBe('too-low'); // lowered in the wallet, or taken back since
    for (const bad of ['0x', '0x01', null, 7]) expect(await read(bad), String(bad)).toBe('unknown');
  });

  it('V5-FIX-1: without a receipt of its own, only an allowance of this account for the proxy that covers the amount counts', async () => {
    for (const none of [null, receipt({ to: PROXY }), receipt({ from: `0x${'66'.repeat(20)}` })]) { // replaced, or the hash of another transaction
      const enough = rpc(none, word(1_000n));
      expect(await ask(enough)).toBe('confirmed');
      const arg = (a: Hex): string => a.slice(2).padStart(64, '0');
      expect(enough.request.mock.calls.filter(([m]) => m === 'eth_call')).toEqual([['eth_call', [{ to: TOKEN, data: `0xdd62ed3e${arg(FROM)}${arg(PROXY)}` }, 'latest']]]);
      expect(await ask(rpc(none, word(999n)))).toBe('unknown');
      for (const bad of ['0x', '0x01', null, 7]) expect(await ask(rpc(none, bad)), String(bad)).toBe('unknown');
    }
  });

  it('V5-FIX-1: an approval that failed, a node that is down and a lock are not covered up by an allowance', async () => {
    expect(await ask(rpc(receipt({ status: '0x0' }), ALL))).toBe('reverted');
    expect(await ask(rpc({ ...receipt(), blockNumber: 'x' }, ALL))).toBe('unknown');
    const locked = rpc(null, ALL);
    expect(await approvalState(pollReceipt, locked, HASH, s, () => Promise.reject(new Error('locked')))).toBe('unknown');
    expect(locked.request.mock.calls.map(([m]) => m)).toEqual(['eth_getTransactionReceipt']);
  });
});
