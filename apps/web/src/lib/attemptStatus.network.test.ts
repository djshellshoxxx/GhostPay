// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestLocks } from '../test/locks';
import { mockRpc } from '../test/mockRpc';
import { ATTEMPT_JOURNAL_KEY, readAttempts, type WalletAttempt } from './duplicateAttemptJournal';
import { linkReplacement, resolveAttempt } from './attemptStatus';

const original = `0x${'1'.repeat(64)}`;
const replacement = `0x${'2'.repeat(64)}`;
const account = `0x${'3'.repeat(40)}`;
const to = `0x${'4'.repeat(40)}`;
const blockHash = `0x${'5'.repeat(64)}`;
const access = { storage: window.localStorage };

beforeEach(() => {
  window.localStorage.clear();
  installTestLocks();
});

/** All transaction data stays cached on the reviewed chain even if the live endpoint changes. */
function fixture(mined: string | null = original, fields: Partial<WalletAttempt> = {}) {
  const record: WalletAttempt = {
    id: '00000000-0000-4000-8000-000000000001', key: `0x${'a'.repeat(64)}`, chainId: 84532, account,
    kind: 'payment', createdAt: 1, status: 'submitted', hash: original, ...fields,
  };
  access.storage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify([record]));
  const receipt = { transactionHash: mined, from: account, to, status: '0x1', blockNumber: '0x1', blockHash, logs: ['original'] };
  const endpoint: { chain: string; after?: (method: string, hash: unknown) => void } = { chain: '0x14a34' };
  const rpc = mockRpc(record.chainId, (method, [hash]) => {
    if (method === 'eth_chainId') return endpoint.chain;
    endpoint.after?.(method, hash);
    switch (method) {
      case 'eth_getTransactionByHash':
        return {
          hash, from: account, to, value: '0x1', input: '0xabcd', nonce: '0x7', chainId: '0x14a34',
          blockHash: hash === mined ? blockHash : null, blockNumber: hash === mined ? '0x1' : null,
        };
      case 'eth_getTransactionReceipt': return hash === mined ? receipt : null;
      case 'eth_getBlockByNumber': return { hash: blockHash, parentHash: original };
      case 'eth_blockNumber': return '0x2';
      case 'eth_getTransactionCount': return '0x7';
      default: throw new Error(`unexpected ${method}`);
    }
  });
  return { rpc, record, receipt, endpoint };
}

describe('manual wallet status uses the live network', () => {
  it.each(['0x1', '0x014a34'])('withholds hashes and the account on a wrong or malformed chain %s', async (reported) => {
    const { rpc, record, endpoint } = fixture();
    endpoint.chain = reported;
    await expect(resolveAttempt(rpc, record, { access })).resolves.toEqual({ state: 'rpc-error' });
    await expect(linkReplacement(record.id, replacement, rpc, access)).rejects.toThrow(/could not be checked/);
    expect(rpc.calls.map(c => c.method)).toEqual(['eth_chainId', 'eth_chainId']);
    expect(readAttempts()).toEqual([record]);
  });

  it.each(['eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getTransactionCount'])(
    'does not trust a pending nonce after a network change during %s', async (during) => {
      const { rpc, record, endpoint } = fixture(null);
      endpoint.after = method => { if (method === during) endpoint.chain = '0x1'; };
      await expect(resolveAttempt(rpc, record, { access })).resolves.toEqual({ state: 'rpc-error' });
      expect(endpoint.chain).toBe('0x1');
      if (during !== 'eth_getTransactionCount') expect(rpc.calls.some(c => c.method === 'eth_getTransactionCount')).toBe(false);
      expect(readAttempts()).toEqual([record]);
    },
  );

  it.each([
    ['original', 'head'], ['original', 'second header'],
    ['replacement', 'head'], ['replacement', 'second header'],
  ])('refuses the cached %s outcome when the network changes during the %s', async (which, during) => {
    const { rpc, record, endpoint } = which === 'original' ? fixture() : fixture(replacement, { nonce: 7, replacements: [replacement] });
    let headers = 0;
    endpoint.after = method => {
      if (method === 'eth_getBlockByNumber') headers++;
      if (during === 'head' ? method === 'eth_blockNumber' : headers === 2) endpoint.chain = '0x1';
    };
    await expect(resolveAttempt(rpc, record, { access })).resolves.toEqual({ state: 'rpc-error' });
    expect(endpoint.chain).toBe('0x1');
    expect(rpc.calls.at(-1)?.method).toBe('eth_chainId');
    expect(readAttempts()).toEqual([record]);
  });

  it.each(['original', 'replacement', 'replacement with recorded nonce'])('never links after switching during lookup of the %s', async (which) => {
    const during = which === 'original' ? original : replacement;
    const { rpc, record, endpoint } = fixture(original, which === 'replacement with recorded nonce' ? { nonce: 7 } : {});
    endpoint.after = (method, hash) => {
      if (method === 'eth_getTransactionByHash' && hash === during) endpoint.chain = '0x1';
    };
    await expect(linkReplacement(record.id, replacement, rpc, access)).rejects.toThrow(/could not be checked/);
    expect(endpoint.chain).toBe('0x1');
    if (during === original) expect(rpc.calls.some(c => c.params[0] === replacement)).toBe(false);
    expect(readAttempts()).toEqual([record]);
  });

  it('does not report a missing transaction after a chain switch during the receipt lookup', async () => {
    const { record } = fixture();
    let network = '0x14a34';
    const rpc = mockRpc(record.chainId, method => {
      if (method === 'eth_chainId') return network;
      if (method === 'eth_getTransactionReceipt') network = '0x1';
      return null;
    });
    await expect(resolveAttempt(rpc, record, { access })).resolves.toEqual({ state: 'rpc-error' });
    expect(network).toBe('0x1');
    expect(rpc.calls.at(-1)?.method).toBe('eth_chainId');
    expect(readAttempts()).toEqual([record]);
  });

  it('rechecks identity after waiting for a best-effort nonce save', async () => {
    const { rpc, record, endpoint } = fixture();
    const lockManager = { request: () => {
      endpoint.chain = '0x1';
      return Promise.reject(new Error('lock unavailable'));
    } };
    await expect(resolveAttempt(rpc, record, { access: { ...access, lockManager } })).resolves.toEqual({ state: 'rpc-error' });
    expect(endpoint.chain).toBe('0x1');
    expect(readAttempts()).toEqual([record]);
  });

  it('observes the matching original receipt before more reads without storing it in history or the result', async () => {
    const { rpc, record, endpoint, receipt } = fixture();
    endpoint.after = method => { if (method === 'eth_getBlockByNumber') receipt.logs.length = 0; };
    const observed: string[] = [];
    const outcome = await resolveAttempt(rpc, record, { access, onReceipt: (tx, raw) => {
      if (tx.hash === original && raw === receipt) observed.push(...receipt.logs);
    } });
    expect(observed).toEqual(['original']);
    expect(outcome).toEqual({ state: 'confirmed', blockNumber: 1n, blockHash, confirmations: 2n, nonce: 7 });
    expect(readAttempts()).toEqual([{ ...record, nonce: 7 }]);
  });

  it('never forwards replacement or inconsistent original receipts to checkout', async () => {
    const onReceipt = vi.fn();
    const linked = fixture(replacement, { nonce: 7, replacements: [replacement] });
    await expect(resolveAttempt(linked.rpc, linked.record, { access, onReceipt })).resolves.toMatchObject({ state: 'replaced' });
    const bad = fixture();
    bad.receipt.blockNumber = '0x2';
    await expect(resolveAttempt(bad.rpc, bad.record, { access, onReceipt })).resolves.toEqual({ state: 'rpc-error' });
    expect(onReceipt).not.toHaveBeenCalled();
  });
});
