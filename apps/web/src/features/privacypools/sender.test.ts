// @vitest-environment jsdom
import { TxNotSentError } from '@ghostpay/external-pools-privacypools';
import { keccak256, parseTransaction, recoverTransactionAddress, type Hex, type TransactionSerialized } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession } from '../../lib/session';
import * as appState from '../../state';
import { mockRpc } from '../../test/mockRpc';
import { receivedPayment } from './depositor.testutil';
import { bindPoolVault, depositorSender, parseSignerRef, encodeSignerRef } from './sender';

const ENTRY = '0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB' as const;

interface NodeOptions { balance?: bigint; pending?: bigint; raws?: Hex[]; status?: Hex; receiptAfter?: number; callFails?: boolean; sendFails?: boolean; heads?: Hex[] }

function node(o: NodeOptions = {}) {
  let polls = 0;
  return mockRpc(11155111, (method, params) => {
    switch (method) {
      case 'eth_getTransactionCount': return params[1] === 'pending' ? `0x${(o.pending ?? 0n).toString(16)}` : '0x0';
      case 'eth_estimateGas': return '0x30000';
      case 'eth_gasPrice': return '0x3b9aca00';
      case 'eth_getBalance': return `0x${(o.balance ?? 10n ** 18n).toString(16)}`;
      case 'eth_call': if (o.callFails === true) { const e = Object.assign(new Error('execution reverted'), { code: 3 }); throw e; } return '0x';
      case 'eth_sendRawTransaction':
        if (o.sendFails === true) throw new Error('connection reset');
        o.raws?.push(params[0] as Hex);
        return keccak256(params[0] as Hex);
      case 'eth_getTransactionReceipt':
        polls += 1;
        return polls <= (o.receiptAfter ?? 0) ? null : { transactionHash: params[0], status: o.status ?? '0x1', blockNumber: '0x10', from: ENTRY, to: ENTRY, logs: [] };
      case 'eth_blockNumber': return o.heads?.shift() ?? '0x11';
      default: throw new Error(`unexpected ${method}`);
    }
  });
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  appState.resetSweepAttemptsForTests();
});

const noSleep = () => Promise.resolve();

function setup(o: NodeOptions = {}) {
  const { announcement, owner } = receivedPayment();
  const tx = { from: owner, to: ENTRY, data: '0x1234' as Hex, value: 7n, chainId: 11155111, description: 'd', kind: 'deposit' as const };
  const rpc = node(o);
  const hashes: Hex[] = [];
  const send = depositorSender({ rpc, owner, announcement, reviewed: [tx], sleep: noSleep, maxFeePerGas: 10n ** 12n, maxPolls: 5 });
  const run = () => send(tx, (h) => { hashes.push(h); return Promise.resolve(); });
  return { tx, rpc, hashes, send, run, owner, announcement };
}

const failure = async (p: Promise<unknown>): Promise<unknown> => p.then(() => { throw new Error('expected a failure'); }, (e: unknown) => e);

describe('depositing-address sender', () => {
  it('signs exactly the reviewed transaction with the stealth key and reports the hash before sending', async () => {
    const raws: Hex[] = [];
    const s = setup({ raws, receiptAfter: 1 });
    const receipt = await s.run();
    const raw = raws[0] as TransactionSerialized;
    const parsed = parseTransaction(raw);
    expect([parsed.to?.toLowerCase(), parsed.data, parsed.value, parsed.chainId]).toEqual([ENTRY.toLowerCase(), '0x1234', 7n, 11155111]);
    await expect(recoverTransactionAddress({ serializedTransaction: raw })).resolves.toBe(s.owner);
    expect(s.hashes).toEqual([keccak256(raw)]);
    expect(receipt).toMatchObject({ transactionHash: keccak256(raw), blockNumber: 16n, status: 'success', confirmations: 2, from: ENTRY, to: ENTRY });
  });

  it('sends nothing that was not reviewed, and nothing twice', async () => {
    const s = setup();
    await expect(failure(s.send({ ...s.tx, value: 8n }, noSleep))).resolves.toBeInstanceOf(TxNotSentError);
    await s.run();
    await expect(failure(s.run())).resolves.toBeInstanceOf(TxNotSentError);
    expect(s.rpc.calls.filter((c) => c.method === 'eth_sendRawTransaction')).toHaveLength(1);
  });

  it.each<[string, NodeOptions, RegExp]>([
    ['an earlier pending transaction', { pending: 1n }, /pending/i],
    ['too little ETH for value and gas', { balance: 8n }, /ETH/],
    ['a reverting dry run', { callFails: true }, /dry run/i],
  ])('refuses before signing on %s', async (_name, options, message) => {
    const s = setup(options);
    const error = await failure(s.run());
    expect(error).toBeInstanceOf(TxNotSentError);
    expect((error as Error).message).toMatch(message);
    expect(s.hashes).toEqual([]);
  });

  it('refuses when the vault authorization or the seller keys changed', async () => {
    const s = setup();
    const send = depositorSender({ rpc: s.rpc, owner: s.owner, announcement: s.announcement, reviewed: [s.tx], sleep: noSleep, maxFeePerGas: 10n ** 12n, assertAuthorized: () => { throw new Error('locked'); } });
    await expect(failure(send(s.tx, noSleep))).resolves.toBeInstanceOf(TxNotSentError);
    const t = setup();
    clearSession();
    await expect(failure(t.run())).resolves.toBeInstanceOf(TxNotSentError);
  });

  it('broadcasts nothing once the pool vault it was made under is locked, even with another one open', async () => {
    const vault = { unlocked: true };
    bindPoolVault(vault);
    const before = setup();
    vault.unlocked = false;
    bindPoolVault({ unlocked: true });
    await expect(failure(before.run())).resolves.toBeInstanceOf(TxNotSentError);
    expect(before.hashes).toEqual([]);

    // Locked after signing, while the hash is being journalled.
    const open = { unlocked: true };
    bindPoolVault(open);
    const during = setup();
    await expect(failure(during.send(during.tx, () => {
      open.unlocked = false;
      return Promise.resolve();
    }))).resolves.toBeInstanceOf(TxNotSentError);
    for (const s of [before, during]) expect(s.rpc.calls.map((c) => c.method)).not.toContain('eth_sendRawTransaction');
    bindPoolVault({ unlocked: true });
  });

  it('refuses when the announcement does not derive the depositing address', async () => {
    const s = setup();
    const other = receivedPayment();
    const send = depositorSender({ rpc: s.rpc, owner: other.owner, announcement: s.announcement, reviewed: [{ ...s.tx, from: other.owner }], sleep: noSleep, maxFeePerGas: 10n ** 12n });
    await expect(failure(send({ ...s.tx, from: other.owner }, noSleep))).resolves.toBeInstanceOf(TxNotSentError);
  });

  it('treats a failed broadcast or a missing receipt as unknown, not as unsent', async () => {
    for (const options of [{ sendFails: true }, { receiptAfter: 100 }]) {
      const s = setup(options);
      const error = await failure(s.run());
      expect(error).not.toBeInstanceOf(TxNotSentError);
      expect(s.hashes).toHaveLength(1);
    }
  });

  it('sends nothing until the hash is journalled, and nothing if it cannot be', async () => {
    const s = setup();
    await failure(s.send(s.tx, () => Promise.reject(new Error('disk full'))));
    expect(s.rpc.calls.map((c) => c.method)).not.toContain('eth_sendRawTransaction');

    const t = setup();
    let journalled: () => void = () => undefined;
    let asked = false;
    const sent = t.send(t.tx, () => { asked = true; return new Promise<void>((resolve) => { journalled = resolve; }); });
    await vi.waitFor(() => { expect(asked).toBe(true); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.rpc.calls.map((c) => c.method)).not.toContain('eth_sendRawTransaction');
    journalled();
    await sent;
    expect(t.rpc.calls.map((c) => c.method)).toContain('eth_sendRawTransaction');
  });

  it('does not sign while a sweep from the same address has no known outcome', async () => {
    const s = setup();
    await appState.recordSweepAttempt({ chainId: 11155111, owner: s.owner, status: 'unknown-after-handoff', expectedHash: `0x${'ab'.repeat(32)}` });
    const error = await failure(s.run());
    expect(error).toBeInstanceOf(TxNotSentError);
    expect((error as Error).message).toMatch(/sweep/i);
    expect(s.hashes).toEqual([]);
  });

  it('keeps waiting while the receipt has only one confirmation', async () => {
    const s = setup({ heads: ['0x10', '0x10', '0x11'] });
    await expect(s.run()).resolves.toMatchObject({ confirmations: 2 });
    expect(s.rpc.calls.filter((c) => c.method === 'eth_getTransactionReceipt')).toHaveLength(3);
  });

  it('returns a reverted receipt as reverted', async () => {
    await expect(setup({ status: '0x0' }).run()).resolves.toMatchObject({ status: 'reverted' });
  });

  it('waits for two confirmations before settling a reverted receipt', async () => {
    const s = setup({ status: '0x0', heads: ['0x10', '0x10', '0x11'] });
    await expect(s.run()).resolves.toMatchObject({ status: 'reverted', confirmations: 2 });
    expect(s.rpc.calls.filter((c) => c.method === 'eth_getTransactionReceipt')).toHaveLength(3);
  });

  it('treats malformed receipt status as unknown instead of reverted', async () => {
    for (const badStatus of ['0x2', undefined] as const) {
      const { announcement, owner } = receivedPayment();
      const tx = { from: owner, to: ENTRY, data: '0x1234' as Hex, value: 7n, chainId: 11155111, description: 'd', kind: 'deposit' as const };
      const rpc = mockRpc(11155111, (method, params) => {
        switch (method) {
          case 'eth_getTransactionCount': return '0x0';
          case 'eth_estimateGas': return '0x30000';
          case 'eth_gasPrice': return '0x3b9aca00';
          case 'eth_getBalance': return `0x${(10n ** 18n).toString(16)}`;
          case 'eth_call': return '0x';
          case 'eth_sendRawTransaction': return keccak256(params[0] as Hex);
          case 'eth_getTransactionReceipt': return { transactionHash: params[0], status: badStatus, blockNumber: '0x10', from: ENTRY, to: ENTRY, logs: [] };
          case 'eth_blockNumber': return '0x12';
          default: throw new Error(`unexpected ${method}`);
        }
      });
      const send = depositorSender({ rpc, owner, announcement, reviewed: [tx], sleep: noSleep, maxFeePerGas: 10n ** 12n, maxPolls: 2 });
      await expect(failure(send(tx, () => Promise.resolve()))).resolves.toMatchObject({ translation: { key: 'privacyPools.error.unknownOutcome' } });
    }
  });

  it('retries polling when eth_blockNumber throws transiently', async () => {
    const { announcement, owner } = receivedPayment();
    const tx = { from: owner, to: ENTRY, data: '0x1234' as Hex, value: 7n, chainId: 11155111, description: 'd', kind: 'deposit' as const };
    let headCalls = 0;
    const rpc = mockRpc(11155111, (method, params) => {
      switch (method) {
        case 'eth_getTransactionCount': return '0x0';
        case 'eth_estimateGas': return '0x30000';
        case 'eth_gasPrice': return '0x3b9aca00';
        case 'eth_getBalance': return `0x${(10n ** 18n).toString(16)}`;
        case 'eth_call': return '0x';
        case 'eth_sendRawTransaction': return keccak256(params[0] as Hex);
        case 'eth_getTransactionReceipt': return { transactionHash: params[0], status: '0x1', blockNumber: '0x10', from: ENTRY, to: ENTRY, logs: [] };
        case 'eth_blockNumber':
          headCalls += 1;
          if (headCalls === 1) throw new Error('temporary rpc error');
          return '0x11';
        default: throw new Error(`unexpected ${method}`);
      }
    });
    const send = depositorSender({ rpc, owner, announcement, reviewed: [tx], sleep: noSleep, maxFeePerGas: 10n ** 12n, maxPolls: 3 });
    await expect(send(tx, () => Promise.resolve())).resolves.toMatchObject({ status: 'success', confirmations: 2 });
    expect(headCalls).toBe(2);
  });

  it('keeps only the public announcement as the signer reference', () => {
    const { announcement } = receivedPayment();
    const ref = encodeSignerRef(announcement);
    expect(parseSignerRef(ref)).toEqual(announcement);
    expect(() => parseSignerRef('{}')).toThrow();
    expect(() => parseSignerRef('not json')).toThrow();
  });
});
